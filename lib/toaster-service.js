/**
 * Host-side M9.7 Toaster & File Dock orchestration service (Unified v3 Model).
 *
 * Responsibilities:
 * - Manage unified global toasters (`toasters.json` v3), per-workspace placements, global/topbar pins,
 *   and rail preferences;
 * - Manage embedded per-toaster folder watch routes (`watchRoutes[]`) with single-level fs.watch,
 *   DAG anti-loop guardrails, path placeholders, and 5-hop runtime circuit breaker;
 * - Manage unified global File Dock + recent unpinned history (pure Pin pointers with existence stat);
 * - Inspect file/folder drops, compute content/set fingerprints, detect duplicates against ledger;
 * - Schedule per-toaster concurrent jobs (cap = 5 per toaster) and event triggers (daily/interval);
 * - Execute jobs via isolated Agent sessions (default DeepSeek Flash + lowest effort via
 *   `resolveSummaryModelSpec`, hidden cwd under `<DATA_DIR>/toaster-runs/<jobId>/`), lightweight
 *   direct `ctx.llm.stream`, or reserved S3 code hook;
 * - Provide ephemeral Test Run sandbox (`testRunStart` / `testRunCleanup`) that behaves identically
 *   to real toasters without polluting ledger/batches and physically wipes all outputs on cleanup.
 *
 * Zero module-level mutable state.
 */
import crypto from 'node:crypto'
import { constants as fsConstants, existsSync, watch as defaultFsWatch, promises as fsp } from 'node:fs'
import path from 'node:path'
import { copyTree as defaultCopyTree, ensureDirectory as defaultEnsureDirectory } from './core.js'
import { extractLatestAssistantFullText, resolveSummaryModelSpec } from './card-summary.js'
import {
  attachSessionExclusive,
  readHostModelCatalog,
  readWorkspacePath,
  selectSessionLocalModel,
} from './host-compat.js'
import { inheritedSeedCut, prepareClonedEvents } from './session-transfer.js'
import { internalChildDir, isAnyToasterRunPath, isLegacyToasterRunPath } from './internal-workspaces.js'
import { pruneMapByTtl } from './bounded-map.js'

const MAX_RECENT_AUTO_OUTPUTS = 500
import {
  DEFAULT_WATCH_DEBOUNCE_MS,
  DOCK_HISTORY_DISPLAY_LIMIT,
  LARGE_BATCH_CONFIRM_THRESHOLD,
  MAX_CHAIN_DEPTH,
  MAX_DOCK_HISTORY,
  MAX_PER_TOASTER_CONCURRENCY,
  NO_UPDATE_TOKEN,
  allocateManagedOutputDir,
  canTrashManagedOutputDir,
  canTrashManagedOutputDirReal,
  computeFileContentHash,
  computeSetFingerprint,
  createToasterStore,
  effectiveRouteOutputDir,
  extractPlacementCardsFromToasters,
  extractRuntimeStateFromToasters,
  fileBaselineSignature,
  isNoUpdateReply,
  isSameOrChildPath,
  localDateKey,
  matchesFileFilter,
  normalizeSlashPath,
  normalizeWorkspaceKey,
  partitionPinnedDockItems,
  renderOutputFilename,
  resolveToasterPath,
  resolveUniquePath,
  rewritePathPrefix,
  sanitizeFilename,
  sanitizeRailPrefs,
  sanitizeToaster,
  sanitizeWatchRoute,
  validateManualDropLoop,
  validateUnifiedPipelineDag,
} from './toaster-store.js'

const PATH_PLACEHOLDER_RE = /\{\{(?:source_dir|parent_dir|workspace_dir)\}\}/i

const STAGE_COPY_LIMIT_BYTES = 64 * 1024 * 1024
const LLM_INPUT_MAX_CHARS = 60000
const PROMOTE_OUTPUT_EXCERPT_CHARS = 24000
const PROMOTE_TRANSCRIPT_EXCERPT_CHARS = 12000
const AGENT_POLL_MS = 600
const AGENT_DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_SCHEDULER_TICK_MS = 30 * 1000
const RECENT_OUTPUT_TTL_MS = 10 * 60 * 1000
const TEXT_EXCERPT_EXTS = new Set(['.md', '.txt', '.json', '.csv', '.yaml', '.yml', '.xml', '.html', '.log', '.rst'])

function resolveDep(dep) {
  return typeof dep === 'function' ? dep() : dep || null
}

function cancelSessionSafe(controller, sessionId) {
  if (!sessionId || !controller || typeof controller.cancel !== 'function') return
  try {
    Promise.resolve(controller.cancel({ sessionId })).catch(() => {})
  } catch {
    /* best effort */
  }
}

/**
 * Normalize `sessionController.state().pendingInput`.
 * Real DSH Host returns `pendingInput` as an Array (`[]` when idle/no approvals!).
 */
export function normalizePendingInput(raw) {
  if (!raw) return null
  if (Array.isArray(raw)) {
    const kinds = raw
      .map((item) => {
        if (typeof item === 'string') return item.trim()
        if (item && typeof item === 'object') return String(item.kind || item.type || item.toolName || '').trim()
        return ''
      })
      .filter(Boolean)
    if (kinds.length === 0) return null
    const primary = kinds.includes('question') ? 'question' : 'approval'
    const firstObj = raw.find((item) => item && typeof item === 'object') || null
    return firstObj ? Object.assign({ kind: primary, kinds }, firstObj) : { kind: primary, kinds }
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? { kind: trimmed } : null
  }
  if (typeof raw === 'object') {
    if (raw.pending === false) return null
    const values = Object.values(raw)
    if (values.length === 0) return null
    const hasActive = values.some((v) => (Array.isArray(v) ? v.length > 0 : Boolean(v)))
    return hasActive ? raw : null
  }
  return null
}

/**
 * Extract the latest NON-EMPTY assistant text reply from a session events page.
 */
export function extractFinalAssistantReply(page) {
  const records =
    page && Array.isArray(page.records) ? page.records : page && Array.isArray(page.events) ? page.events : []
  if (records.length === 0) return { text: '', seq: null }
  const primary = extractLatestAssistantFullText(records)
  if (primary && primary.text && primary.text.trim()) {
    return { text: primary.text.trim(), seq: primary.seq }
  }
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i]
    const ev = rec && rec.event && typeof rec.event === 'object' ? rec.event : rec
    if (!ev || ev.type !== 'assistant/message') continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : null
    if (!data) continue
    const msg = data.message && typeof data.message === 'object' ? data.message : null
    const content = msg ? msg.content : data.content
    let text = ''
    if (typeof content === 'string') {
      text = content.replace(/\r\n?/g, '\n').trim()
    } else if (Array.isArray(content)) {
      const parts = []
      for (const block of content) {
        if (!block) continue
        if (typeof block === 'string' && block.trim()) {
          parts.push(block)
        } else if (
          (block.type === 'text' || block.type === 'output_text') &&
          typeof block.text === 'string' &&
          block.text
        ) {
          parts.push(block.text)
        }
      }
      text = parts.join('\n').replace(/\r\n?/g, '\n').trim()
    }
    if (text) {
      const rawSeq = ev.seq !== undefined && ev.seq !== null ? ev.seq : rec && rec.seq
      const seq = typeof rawSeq === 'number' && Number.isFinite(rawSeq) ? rawSeq : null
      return { text, seq }
    }
  }
  return { text: '', seq: null }
}

function makeTimeoutSignal(ms) {
  try {
    return AbortSignal.timeout(ms)
  } catch {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ms)
    if (typeof timer.unref === 'function') timer.unref()
    return controller.signal
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (typeof timer.unref === 'function') timer.unref()
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function walkFilesRecursive(rootDir, baseDir = rootDir) {
  const out = []
  let entries = []
  try {
    entries = await fsp.readdir(rootDir, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw error
  }
  for (const dirent of entries) {
    const full = path.join(rootDir, dirent.name)
    if (dirent.isDirectory()) {
      const sub = await walkFilesRecursive(full, baseDir)
      out.push(...sub)
    } else if (dirent.isFile()) {
      const stat = await fsp.stat(full).catch(() => null)
      out.push({
        path: full,
        name: dirent.name,
        relativePath: path.relative(baseDir, full).replace(/\\/g, '/'),
        size: stat ? Number(stat.size) || 0 : 0,
        mtime: stat ? Number(stat.mtimeMs) || 0 : 0,
      })
    }
  }
  return out
}

export function extractSessionTranscriptExcerpt(page, maxChars = PROMOTE_TRANSCRIPT_EXCERPT_CHARS) {
  const records =
    page && Array.isArray(page.records) ? page.records : page && Array.isArray(page.events) ? page.events : []
  if (records.length === 0) return ''
  const turns = []
  let seenFirstUser = false
  for (const rec of records) {
    const ev = rec && rec.event && typeof rec.event === 'object' ? rec.event : rec
    if (!ev || (ev.type !== 'user/message' && ev.type !== 'assistant/message')) continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : null
    if (!data) continue
    const msg = data.message && typeof data.message === 'object' ? data.message : null
    const content = msg ? msg.content : data.content
    let text = ''
    if (typeof content === 'string') {
      text = content.replace(/\r\n?/g, '\n').trim()
    } else if (Array.isArray(content)) {
      const parts = []
      for (const block of content) {
        if (!block) continue
        if (typeof block === 'string' && block.trim()) parts.push(block)
        else if (
          (block.type === 'text' || block.type === 'output_text') &&
          typeof block.text === 'string' &&
          block.text
        ) {
          parts.push(block.text)
        }
      }
      text = parts.join('\n').replace(/\r\n?/g, '\n').trim()
    }
    if (!text) continue
    if (ev.type === 'user/message') {
      if (!seenFirstUser) {
        seenFirstUser = true
        continue
      }
      turns.push(`**用户追问**：\n${text}`)
    } else {
      turns.push(`**助手回复**：\n${text}`)
    }
  }
  if (turns.length === 0) return ''
  let joined = turns.join('\n\n---\n\n')
  if (joined.length > maxChars) {
    joined = '…（较早对话已省略）…\n\n' + joined.slice(-maxChars)
  }
  return joined
}

const JOB_STATUS_LABELS = Object.freeze({
  done: '已完成',
  cancelled: '已中途停止（未完成）',
  interrupted: '重启中断（未完成）',
  error: '执行失败',
  running: '运行中',
  pending: '待审批',
  queued: '排队中',
})

export function buildPromoteHandoffPrompt(context = {}) {
  const toaster = context.toaster || {}
  const job = context.job || {}
  const inputs = Array.isArray(context.inputs) ? context.inputs : []
  const outputs = Array.isArray(context.outputs) ? context.outputs : []
  const outputExcerpts = Array.isArray(context.outputExcerpts) ? context.outputExcerpts : []
  const transcriptExcerpt = String(context.transcriptExcerpt || '').trim()
  const toasterLabel = `${toaster.icon || '🍞'} ${toaster.name || context.toasterName || '面包机'}`
  const statusLabel = JOB_STATUS_LABELS[job.status] || '已结束'

  const lines = [
    `以下是从面包机「${toasterLabel}」转正到当前工作区的任务上下文（原任务状态：${statusLabel}）。`,
    '请先吸收下方背景、文件路径与已有内容，仅用 1～2 句话简短确认已载入上下文并等待我的后续追问——**不要重新执行原任务，也不要主动调用工具修改文件**。',
  ]

  if (job.label) {
    lines.push('', `### 任务名称`, `- ${job.label}`)
  }
  if (job.error) {
    lines.push('', `### 原任务异常说明`, `- ${job.error}`)
  }
  if (inputs.length > 0) {
    lines.push('', '### 原始输入文件')
    for (const item of inputs) {
      if (item && item.path) lines.push(`- \`${item.path}\``)
    }
  }
  if (outputs.length > 0) {
    lines.push('', '### 面包机已产出文件')
    for (const out of outputs) {
      if (out && out.path) lines.push(`- ${out.name || path.basename(out.path)}：\`${out.path}\``)
    }
  }
  for (const ex of outputExcerpts) {
    if (!ex || !ex.text) continue
    lines.push('', `### 产出文件内容（${ex.name || '摘要'}）`, '', ex.text)
    if (ex.truncated) lines.push('', '_（内容较长已截断，完整内容请直接读取上述产出文件路径）_')
  }
  if (transcriptExcerpt) {
    lines.push('', '### 原隔离会话记录 / 进展摘要', '', transcriptExcerpt)
  }
  return lines.join('\n').trim()
}

export function buildAgentPrompt(toaster, context) {
  const inputPathsList = (context.inputs || []).map((item) => item.stagedPath || item.originalPath)
  const firstInput = (context.inputs && context.inputs[0]) || { originalPath: '', stagedPath: '', name: '' }
  const defaultOutputFilename = String(context.defaultOutputFilename || 'output.md')
  const outputDir = String(context.outputDir || '')
  const outputFile = outputDir ? path.join(outputDir, defaultOutputFilename) : defaultOutputFilename
  const templateVars = {
    input_path: firstInput.stagedPath || firstInput.originalPath || '',
    original_path: firstInput.originalPath || '',
    input_name: firstInput.name || '',
    input_paths: inputPathsList.map((p) => `- ${p}`).join('\n'),
    output_dir: outputDir,
    output_file: outputFile,
    default_output_filename: defaultOutputFilename,
    workspace_path: context.workspacePath || '',
    folder_name: context.folderName || '',
  }
  const rawPrompt = String((toaster && toaster.prompt) || '')
  const body = rawPrompt.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_, key) => {
    const k = String(key || '').toLowerCase()
    return Object.prototype.hasOwnProperty.call(templateVars, k) ? templateVars[k] : ''
  })
  const inputBlock =
    (context.inputs || []).length > 0 && !rawPrompt.includes('{{input_path')
      ? `\n\n输入文件列表：\n${templateVars.input_paths}`
      : ''
  const deliveryMode = (toaster && toaster.deliveryMode) || 'file'
  const needsFileOutput = deliveryMode !== 'notification'
  const promptAlreadySpecifiesFile = rawPrompt.includes('{{output_file}}') || rawPrompt.includes('{{output_dir}}')
  const parts = [body + inputBlock]
  if (needsFileOutput && !promptAlreadySpecifiesFile) {
    parts.push(
      [
        '---',
        `【输出文件要求】请务必使用写文件工具，将最终结果保存为实际文件写入 \`${outputFile}\`（如需生成多个文件或非 Markdown 格式，请一并写入目录 \`${outputDir}\`）。写入完成后在最终回复中简短确认生成的文件路径即可。`,
      ].join('\n'),
    )
  }
  if (deliveryMode === 'notification') {
    parts.push(
      [
        '---',
        `【通知摘要约定】请直接输出精炼清晰的 Markdown 通知摘要；如果本次检查没有任何值得提醒的新更新，请仅回复 \`${NO_UPDATE_TOKEN}\` 以保持静默。`,
      ].join('\n'),
    )
  } else if (deliveryMode === 'hybrid') {
    parts.push(
      [
        '---',
        `【混合交付约定】请同时在最终回复中给出简明 Markdown 通知摘要；若无新更新且未写入文件，请仅回复 \`${NO_UPDATE_TOKEN}\`。`,
      ].join('\n'),
    )
  }
  return parts.filter(Boolean).join('\n\n').trim()
}

function parseModelChoice(toaster) {
  const configuredModel = typeof toaster.model === 'string' ? toaster.model.trim() : ''
  const configuredEffort = typeof toaster.effort === 'string' ? toaster.effort.trim() : ''
  return { configuredModel, configuredEffort }
}

async function resolveModelForToaster(toaster, sessionController, modelController = null) {
  const { configuredModel, configuredEffort } = parseModelChoice(toaster)
  let catalog = null
  try {
    catalog = await readHostModelCatalog({
      modelController,
      signal: makeTimeoutSignal(8000),
    })
  } catch {
    catalog = null
  }
  return resolveSummaryModelSpec(
    {
      summaryModel: configuredModel,
      summaryEffort: configuredEffort,
    },
    catalog,
  )
}

export function createToasterService(deps = {}) {
  const dataDir = deps.dataDir ? String(deps.dataDir) : ''
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const isActive = typeof deps.isActive === 'function' ? deps.isActive : () => true
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const store = deps.store || createToasterStore({ dataDir, now, onLog })
  const codeRunner =
    typeof deps.codeRunner === 'function'
      ? deps.codeRunner
      : deps.codeRunner && typeof deps.codeRunner.run === 'function'
        ? (ctx, signal) => deps.codeRunner.run(ctx, signal)
        : null
  const copyTree = typeof deps.copyTree === 'function' ? deps.copyTree : defaultCopyTree
  const ensureDirectory = typeof deps.ensureDirectory === 'function' ? deps.ensureDirectory : defaultEnsureDirectory
  const invalidateFiles = typeof deps.invalidateFiles === 'function' ? deps.invalidateFiles : () => {}
  const maxPerToasterConcurrency = Math.max(
    1,
    Math.min(10, Math.floor(Number(deps.concurrency) || MAX_PER_TOASTER_CONCURRENCY)),
  )
  const pollMs = Math.max(20, Math.floor(Number(deps.pollMs) || AGENT_POLL_MS))
  const jobTimeoutMs = Math.max(1000, Math.floor(Number(deps.jobTimeoutMs) || AGENT_DEFAULT_TIMEOUT_MS))
  const watchDebounceMs = Math.max(20, Math.floor(Number(deps.watchDebounceMs) || DEFAULT_WATCH_DEBOUNCE_MS))
  const schedulerTickMs = Math.max(25, Math.floor(Number(deps.schedulerTickMs) || DEFAULT_SCHEDULER_TICK_MS))
  const watchFactory = typeof deps.watchFactory === 'function' ? deps.watchFactory : defaultFsWatch
  const autoStartBackground = deps.autoStartBackground !== false

  let initialized = false
  let initPromise = null
  let disposed = false
  let revision = 1
  let completedSeq = 0
  let notificationSeq = 0
  let lastCompletedBatch = null
  let lastLiveNotification = null
  const shouldStoreNotification =
    typeof deps.shouldStoreNotification === 'function' ? deps.shouldStoreNotification : () => true

  let toasters = []
  let placements = { byWorkspace: {}, railPrefs: sanitizeRailPrefs({}), cards: {} }
  let dock = { global: [], history: [], workspaces: {} }
  let ledger = { entries: [] }
  let batches = []
  let notifications = []
  const LEGACY_SWEEP_VERSION = 2
  let seenByToaster = {}
  let promotedSessions = {}
  let legacySessionsSweptAt = 0
  let legacySessionsSweepVersion = 0
  let legacySweepInFlight = null
  let activeTestRun = null
  let testRunAbortController = null
  const internalWorkspaces = deps.internalWorkspaces || null
  const onSessionPromoted = typeof deps.onSessionPromoted === 'function' ? deps.onSessionPromoted : () => {}

  const runningByToaster = new Map() // toasterId -> Set<jobId>
  const jobControllers = new Map() // jobId -> AbortController
  const inFlightPromotes = new Map() // originalSessionId -> Promise<object>
  const activeWatchers = new Map() // routeId -> { watcher, toasterId, routeId, folderPath, folderKey }
  const watchDebounceTimers = new Map() // `${routeId}::${fileKey}` -> Timeout
  const inFlightWatchedFiles = new Set() // `${toasterId}::${routeId}::${fileKey}`
  const suppressedWatchDirs = new Map() // folderKey -> active in-app write refcount
  const recentAutoOutputs = new Map() // normalizedOutputPath -> { chainDepth, sourceToasterId, sourceRouteId, recordedAt }
  let schedulerTimer = 0

  function sc() {
    return resolveDep(deps.sessionController)
  }

  function mc() {
    return resolveDep(deps.modelController)
  }

  function sessionPersistenceService() {
    return resolveDep(deps.sessionPersistence)
  }

  function projectionCacheService() {
    return resolveDep(deps.sessionProjectionCache)
  }

  function workspaceRegistryService() {
    return resolveDep(deps.workspaceRegistry)
  }

  function llmService() {
    return resolveDep(deps.llm)
  }

  function trashService() {
    return resolveDep(deps.trash)
  }

  function bumpRevision() {
    revision += 1
    return revision
  }

  function syncPlacementCards() {
    placements = Object.assign({}, placements, {
      cards: extractPlacementCardsFromToasters(toasters),
    })
  }

  function persistPlacements() {
    syncPlacementCards()
    const snap = JSON.parse(JSON.stringify(placements))
    return store.writePlacements(snap).then(
      (saved) => {
        placements = saved
        return saved
      },
      (error) => {
        onLog({ event: 'toaster-persist-error', message: String((error && error.message) || error).slice(0, 160) })
      },
    )
  }

  function persistRuntimeState() {
    const snap = extractRuntimeStateFromToasters(toasters, { now: now() })
    return store.writeRuntimeState(snap).catch((error) => {
      onLog({ event: 'toaster-persist-error', message: String((error && error.message) || error).slice(0, 160) })
    })
  }

  async function saveSingleToasterConfig(toaster) {
    const saved = await store.saveToasterConfig(toaster)
    const idx = toasters.findIndex((t) => t && t.id === saved.id)
    if (idx >= 0) {
      toasters[idx] = saved
    }
    return saved
  }

  function persistBatches() {
    const snapBatches = JSON.parse(JSON.stringify(batches))
    const snapNotifications = JSON.parse(JSON.stringify(notifications))
    const snapSeen = Object.assign({}, seenByToaster)
    const snapPromoted = JSON.parse(JSON.stringify(promotedSessions))
    const snapSweptAt = legacySessionsSweptAt
    const snapSweepVer = legacySessionsSweepVersion
    return store
      .writeBatches({
        batches: snapBatches,
        notifications: snapNotifications,
        seenByToaster: snapSeen,
        promotedSessions: snapPromoted,
        legacySessionsSweptAt: snapSweptAt,
        legacySessionsSweepVersion: snapSweepVer,
      })
      .catch((error) => {
        onLog({ event: 'toaster-persist-error', message: String((error && error.message) || error).slice(0, 160) })
      })
  }

  function persistLedger() {
    const snap = { entries: ledger.entries.slice() }
    return store.writeLedger(snap).catch((error) => {
      onLog({ event: 'toaster-persist-error', message: String((error && error.message) || error).slice(0, 160) })
    })
  }

  function findToaster(id) {
    if (!id) return null
    return toasters.find((item) => item && item.id === id) || null
  }

  function promotedTargetSessionIds() {
    const out = new Set()
    for (const rec of Object.values(promotedSessions || {})) {
      if (rec && rec.targetSessionId) out.add(String(rec.targetSessionId))
    }
    return out
  }

  /**
   * Single reference-counting invariant for disposable toaster sessions (v4):
   * A session stays alive ONLY while held by:
   * - active test run
   * - queued / running / pending job
   * - any formal promoted target session (`targetSessionId`, legacy safety)
   * All terminal states (`done`, `error`, `cancelled`, `interrupted`, `notification`)
   * are immediately eligible for automatic cleanup.
   */
  function collectActiveReferencedSessionIds() {
    const refs = promotedTargetSessionIds()
    if (activeTestRun && activeTestRun.sessionId) {
      refs.add(String(activeTestRun.sessionId))
    }
    for (const batch of batches) {
      if (!batch || !Array.isArray(batch.jobs)) continue
      for (const job of batch.jobs) {
        if (!job || !job.sessionId) continue
        if (job.status === 'queued' || job.status === 'running' || job.status === 'pending') {
          refs.add(String(job.sessionId))
        }
      }
    }
    return refs
  }

  function collectRunDirsForSession(sessionId, extraDirs = []) {
    const sid = String(sessionId || '').trim()
    const dirs = new Set()
    for (const d of Array.isArray(extraDirs) ? extraDirs : []) {
      if (d) dirs.add(String(d))
    }
    if (!sid) return Array.from(dirs)
    for (const batch of batches) {
      if (!batch || !Array.isArray(batch.jobs)) continue
      for (const job of batch.jobs) {
        if (!job) continue
        if (String(job.sessionId || '') !== sid && String(job.lastSessionId || '') !== sid) continue
        if (job.runDir) dirs.add(String(job.runDir))
        if (job.id) {
          dirs.add(store.internalRunDir(job.id, { isTestRun: false }))
          dirs.add(store.internalRunDir(job.id, { isTestRun: true }))
          dirs.add(store.jobRunDir(job.id))
        }
      }
    }
    return Array.from(dirs).filter(Boolean)
  }

  function detachCleanedSessionRefs(sessionId, { preservePromoted = true } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) return false
    if (preservePromoted && promotedSessions[sid]) return false
    let changed = false
    for (const batch of batches) {
      if (!batch || !Array.isArray(batch.jobs)) continue
      for (const job of batch.jobs) {
        if (!job) continue
        if (String(job.sessionId || '') === sid) {
          job.sessionId = null
          changed = true
        }
        for (const out of Array.isArray(job.outputs) ? job.outputs : []) {
          if (out && String(out.sessionId || '') === sid) {
            out.sessionId = null
            changed = true
          }
        }
      }
    }
    for (const notif of notifications) {
      if (notif && String(notif.sessionId || '') === sid) {
        notif.sessionId = null
        changed = true
      }
    }
    return changed
  }

  async function disposeDisposableSession(sessionId, options = {}) {
    const sid = String(sessionId || '').trim()
    const runDirs = Array.isArray(options.runDirs) ? options.runDirs.filter(Boolean) : []
    const reason = String(options.reason || 'disposable')

    if (sid && promotedTargetSessionIds().has(sid)) {
      return { ok: true, skipped: true, reason: 'promoted-target', physicalDeleted: false }
    }

    let result = { ok: true, sessionId: sid, physicalDeleted: false, archived: false }
    if (internalWorkspaces && typeof internalWorkspaces.disposeDisposableSession === 'function') {
      result = await internalWorkspaces.disposeDisposableSession(sid, {
        reason,
        runDirs,
        cancel: options.cancel !== false,
        attachFallbackKind: options.attachFallbackKind || '',
      })
    } else {
      if (sid) {
        if (options.cancel !== false) cancelSessionSafe(sc(), sid)
        const persistence = sessionPersistenceService()
        if (persistence && typeof persistence.delete === 'function') {
          try {
            await persistence.delete(sid)
            result.physicalDeleted = true
          } catch {
            /* best effort */
          }
        }
      }
      for (const d of runDirs) {
        await fsp.rm(d, { recursive: true, force: true }).catch(() => {})
      }
    }

    if (sid && options.clearFromBatches !== false) {
      detachCleanedSessionRefs(sid, { preservePromoted: options.preservePromoted !== false })
    }
    return result
  }

  async function cleanupUnreferencedSessions(candidateIds, reason = 'unreferenced', options = {}) {
    const unique = Array.from(
      new Set((Array.isArray(candidateIds) ? candidateIds : []).map((s) => String(s || '').trim()).filter(Boolean)),
    )
    if (unique.length === 0) return { cleanedCount: 0, physicalDeleted: 0 }
    const extraDirs = Array.isArray(options && options.extraDirs) ? options.extraDirs : []
    const retainRecent = Boolean(options && options.retainRecent === true)
    const keepArchived =
      Number.isFinite(Number(options && options.keepArchived)) && Number(options.keepArchived) >= 0
        ? Math.floor(Number(options.keepArchived))
        : 3
    const activeRefs = collectActiveReferencedSessionIds()
    const promotedTargets = promotedTargetSessionIds()
    let cleanedCount = 0
    let physicalDeleted = 0
    let mutated = false

    for (const sid of unique) {
      if (promotedTargets.has(sid)) continue
      if (activeRefs.has(sid)) continue
      const runDirs = collectRunDirsForSession(sid, extraDirs)
      if (retainRecent && internalWorkspaces && typeof internalWorkspaces.archiveAndTrimSessions === 'function') {
        const trimRes = await internalWorkspaces
          .archiveAndTrimSessions('toaster', sid, {
            keepArchived,
            runDirs,
            reason,
            cancel: false,
            activeSessionIds: Array.from(activeRefs),
          })
          .catch(() => null)
        if (trimRes && trimRes.ok) {
          detachCleanedSessionRefs(sid, { preservePromoted: true })
          cleanedCount += Array.isArray(trimRes.purgedIds) ? trimRes.purgedIds.length : 0
          mutated = true
          continue
        }
      }
      const res = await disposeDisposableSession(sid, { reason, runDirs, clearFromBatches: true })
      if (res && !res.skipped) {
        cleanedCount += 1
        if (res.physicalDeleted) physicalDeleted += 1
        mutated = true
      }
    }
    if (mutated) {
      bumpRevision()
      await persistBatches()
    }
    return { cleanedCount, physicalDeleted }
  }

  /**
   * One-time idempotent sweep for historical unpromoted sessions under legacy
   * `<DATA_DIR>/toaster-runs/*`. Preserves all output files & notification texts
   * on disk while removing stale unpromoted legacy sessions & run dirs.
   */
  async function sweepLegacyToasterSessions() {
    if (legacySweepInFlight) return legacySweepInFlight
    const task = (async () => {
      const promotedTargets = promotedTargetSessionIds()
      const activeRunningIds = new Set()
      for (const batch of batches) {
        for (const job of (batch && batch.jobs) || []) {
          if (
            job &&
            job.sessionId &&
            (job.status === 'running' || job.status === 'queued' || job.status === 'pending')
          ) {
            activeRunningIds.add(String(job.sessionId))
          }
        }
      }

      const legacyToClean = new Map() // sid -> Set<runDir>
      const noteCandidate = (sid, runDir) => {
        const cleanSid = String(sid || '').trim()
        if (!cleanSid || promotedTargets.has(cleanSid) || activeRunningIds.has(cleanSid)) return
        if (!legacyToClean.has(cleanSid)) legacyToClean.set(cleanSid, new Set())
        if (runDir) legacyToClean.get(cleanSid).add(String(runDir))
      }

      // 1) Scan Host session list for any historical session whose cwd is inside legacy `toaster-runs/`
      const controller = sc()
      let hostListSucceeded = false
      let hostTotal = 0
      if (controller && typeof controller.list === 'function') {
        try {
          const listed = await controller.list({}, makeTimeoutSignal(12000))
          const items = Array.isArray(listed)
            ? listed
            : Array.isArray(listed && listed.items)
              ? listed.items
              : Array.isArray(listed && listed.sessions)
                ? listed.sessions
                : null
          if (items !== null) {
            hostListSucceeded = true
            hostTotal = items.length
            for (const item of items) {
              if (!item || !item.sessionId || item.running) continue
              if (!isLegacyToasterRunPath(item.cwd, dataDir)) continue
              const sid = String(item.sessionId)
              if (promotedSessions[sid] && promotedSessions[sid].targetSessionId === sid) continue
              noteCandidate(sid, item.cwd)
            }
          }
        } catch (error) {
          onLog({
            event: 'toaster-legacy-sweep-list-retry',
            message: String((error && error.message) || error).slice(0, 160),
          })
        }
      }

      // 2) Scan persisted batches for unpromoted jobs whose runDir was legacy `toaster-runs/<jobId>`
      for (const batch of batches) {
        if (!batch || !Array.isArray(batch.jobs)) continue
        for (const job of batch.jobs) {
          if (!job || !job.sessionId) continue
          const sid = String(job.sessionId)
          if (promotedSessions[sid]) continue
          const isLegacyJob = !job.runDir || isLegacyToasterRunPath(job.runDir, dataDir)
          if (!isLegacyJob) continue
          noteCandidate(sid, job.runDir || (job.id ? store.jobRunDir(job.id) : ''))
        }
      }

      let cleanedCount = 0
      let physicalDeleted = 0
      let archivedCount = 0
      for (const [sid, dirSet] of legacyToClean.entries()) {
        const runDirs = collectRunDirsForSession(sid, Array.from(dirSet))
        const res = await disposeDisposableSession(sid, {
          reason: 'legacy-toaster-sweep',
          runDirs,
          clearFromBatches: true,
          preservePromoted: false,
          // Pull orphan legacy sessions out of "无工作区" into internal `temp` child workspace before archiving!
          attachFallbackKind: 'temp',
        })
        if (res && !res.skipped) {
          cleanedCount += 1
          if (res.physicalDeleted) physicalDeleted += 1
          if (res.archived) archivedCount += 1
        }
      }

      // Remove any leftover non-active directories under legacy `<DATA_DIR>/toaster-runs`
      try {
        const entries = await fsp.readdir(store.runsRoot, { withFileTypes: true })
        for (const entry of entries) {
          if (!entry.isDirectory()) continue
          const full = path.join(store.runsRoot, entry.name)
          const inUse = batches.some((b) =>
            (b && b.jobs ? b.jobs : []).some(
              (j) =>
                j && j.id === entry.name && (j.status === 'running' || j.status === 'queued' || j.status === 'pending'),
            ),
          )
          if (!inUse) {
            await fsp.rm(full, { recursive: true, force: true }).catch(() => {})
          }
        }
      } catch {
        /* legacy toaster-runs directory may not exist */
      }

      // ONLY mark sweep complete once Host sessionController.list() actually succeeded!
      // Otherwise we retry automatically on next getState()/scheduler tick once DSH finishes booting.
      if (hostListSucceeded || !controller || typeof controller.list !== 'function') {
        legacySessionsSweptAt = now()
        legacySessionsSweepVersion = LEGACY_SWEEP_VERSION
      }
      if (cleanedCount > 0) bumpRevision()
      await persistBatches()
      onLog({
        event: 'toaster-legacy-sessions-swept',
        hostListSucceeded,
        hostTotal,
        cleanedCount,
        physicalDeleted,
        archivedCount,
      })
      return { ok: true, hostListSucceeded, cleanedCount, physicalDeleted, archivedCount }
    })()
    legacySweepInFlight = task
    try {
      return await task
    } finally {
      if (legacySweepInFlight === task) legacySweepInFlight = null
    }
  }

  /**
   * Manual / on-demand sweep of all unreferenced unpromoted toaster/temp sessions.
   */
  async function cleanupAllDisposableSessions({ includeLegacy = false } = {}) {
    const activeRefs = collectActiveReferencedSessionIds()
    const promotedTargets = promotedTargetSessionIds()
    const candidates = new Map() // sid -> Set<runDir>

    const note = (sid, runDir) => {
      const cleanSid = String(sid || '').trim()
      if (!cleanSid || promotedTargets.has(cleanSid) || activeRefs.has(cleanSid)) return
      if (!candidates.has(cleanSid)) candidates.set(cleanSid, new Set())
      if (runDir) candidates.get(cleanSid).add(String(runDir))
    }

    // Check batches for any unreferenced sessions
    for (const batch of batches) {
      for (const job of (batch && batch.jobs) || []) {
        if (job && job.sessionId) {
          note(job.sessionId, job.runDir || (job.id ? store.internalRunDir(job.id) : ''))
        }
      }
    }

    // Check Host session list for orphaned sessions inside toaster / temp / legacy toaster-runs
    const controller = sc()
    if (controller && typeof controller.list === 'function') {
      try {
        const listed = await controller.list({}, makeTimeoutSignal(12000))
        const items = listed && Array.isArray(listed.items) ? listed.items : []
        for (const item of items) {
          if (!item || !item.sessionId || item.running) continue
          if (!isAnyToasterRunPath(item.cwd, dataDir)) continue
          const sid = String(item.sessionId)
          if (typeof deps.isSessionHidden === 'function' && deps.isSessionHidden(sid)) continue
          note(sid, item.cwd)
        }
      } catch {
        /* best effort */
      }
    }

    let cleanedCount = 0
    let physicalDeleted = 0
    for (const [sid, dirSet] of candidates.entries()) {
      const runDirs = collectRunDirsForSession(sid, Array.from(dirSet))
      const isLegacy = Array.from(dirSet).some((d) => isLegacyToasterRunPath(d, dataDir))
      const res = await disposeDisposableSession(sid, {
        reason: 'manual-cleanup',
        runDirs,
        clearFromBatches: true,
        attachFallbackKind: isLegacy ? 'temp' : '',
      })
      if (res && !res.skipped) {
        cleanedCount += 1
        if (res.physicalDeleted) physicalDeleted += 1
      }
    }

    if (includeLegacy) {
      const legacyRes = await sweepLegacyToasterSessions()
      cleanedCount += Number(legacyRes.cleanedCount) || 0
      physicalDeleted += Number(legacyRes.physicalDeleted) || 0
    } else if (cleanedCount > 0) {
      bumpRevision()
      await persistBatches()
    }

    return { ok: true, cleanedCount, physicalDeleted, revision }
  }

  function findWatchRoute({ routeId, toasterId, folderPath } = {}) {
    const rid = String(routeId || '').trim()
    const tid = String(toasterId || '').trim()
    const fKey = folderPath ? normalizeSlashPath(folderPath) : ''
    const candidates = tid ? [findToaster(tid)].filter(Boolean) : toasters
    for (const toaster of candidates) {
      const routes = Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []
      for (let idx = 0; idx < routes.length; idx += 1) {
        const route = routes[idx]
        if (!route) continue
        if (rid && route.id === rid) return { toaster, route, routeIndex: idx }
        if (!rid && fKey && normalizeSlashPath(route.folderKey || route.folderPath) === fKey) {
          return { toaster, route, routeIndex: idx }
        }
      }
    }
    // Compatibility: if caller passed a routeId inside `toasterId` (legacy v2 folder instance id).
    if (!rid && tid) {
      for (const toaster of toasters) {
        const routes = Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []
        for (let idx = 0; idx < routes.length; idx += 1) {
          if (routes[idx] && routes[idx].id === tid) {
            return { toaster, route: routes[idx], routeIndex: idx }
          }
        }
      }
    }
    return null
  }

  function isPlacedInAnyWorkspace(toasterId) {
    const byWs =
      placements && placements.byWorkspace && typeof placements.byWorkspace === 'object' ? placements.byWorkspace : {}
    for (const list of Object.values(byWs)) {
      if (Array.isArray(list) && list.includes(toasterId)) return true
    }
    return false
  }

  function hasAnyVisibleSurface(toaster) {
    if (!toaster || toaster.archived) return false
    if (toaster.pinned || toaster.topbarPinned) return true
    if (isPlacedInAnyWorkspace(toaster.id)) return true
    const routes = Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []
    if (routes.some((r) => r && !r.hidden)) return true
    return false
  }

  function hasActiveJobForToaster(toasterId) {
    const activeSet = runningByToaster.get(toasterId)
    if (activeSet && activeSet.size > 0) return true
    for (const batch of batches) {
      if (!batch || batch.toasterId !== toasterId) continue
      for (const job of batch.jobs || []) {
        if (job && (job.status === 'running' || job.status === 'queued' || job.status === 'pending')) {
          return true
        }
      }
    }
    return false
  }

  function isHashActiveForToaster(toasterId, hash) {
    if (!toasterId || !hash) return false
    for (const batch of batches) {
      if (!batch || batch.toasterId !== toasterId) continue
      for (const job of batch.jobs || []) {
        if (!job || (job.status !== 'running' && job.status !== 'queued' && job.status !== 'pending')) continue
        if (job.fingerprint === hash) return true
        if (Array.isArray(job.inputs) && job.inputs.some((it) => it && it.hash === hash)) return true
      }
    }
    return false
  }

  function pushNotificationRecord(entry) {
    const ts = now()
    const record = {
      id: `notif-${crypto.randomUUID().slice(0, 8)}`,
      toasterId: String(entry.toasterId || ''),
      toasterName: String(entry.toasterName || '面包机'),
      toasterIcon: String(entry.toasterIcon || '🍞'),
      toasterColor: String(entry.toasterColor || '#f59e0b'),
      jobId: entry.jobId || null,
      batchId: entry.batchId || null,
      sessionId: entry.sessionId || null,
      workspaceKey: normalizeWorkspaceKey(entry.workspaceKey || entry.workspacePath || ''),
      workspacePath: String(entry.workspacePath || ''),
      routeId: entry.routeId || null,
      routeFolderPath: String(entry.routeFolderPath || ''),
      kind: entry.kind || 'summary',
      level: entry.level || 'info',
      title: String(entry.title || entry.toasterName || '通知').slice(0, 140),
      body: String(entry.body || '').slice(0, 8000),
      outputs: Array.isArray(entry.outputs)
        ? entry.outputs.map((o) => ({ id: o.id, name: o.name, path: o.storedPath || o.path }))
        : [],
      toastEnabled: entry.toastEnabled !== false,
      read: false,
      createdAt: ts,
    }
    const allowStore = shouldStoreNotification() !== false
    if (allowStore) {
      notifications.push(record)
      if (notifications.length > 200) notifications = notifications.slice(-200)
    }
    const shouldToast = record.level === 'error' || (!entry.muted && entry.toastEnabled !== false)
    if (shouldToast) {
      notificationSeq += 1
      lastLiveNotification = record
    }
    return record
  }

  function pruneRecentAutoOutputs() {
    pruneMapByTtl(recentAutoOutputs, RECENT_OUTPUT_TTL_MS, (meta) => (meta && meta.recordedAt) || 0, now())
    while (recentAutoOutputs.size > MAX_RECENT_AUTO_OUTPUTS) {
      const oldest = recentAutoOutputs.keys().next().value
      if (oldest === undefined) break
      recentAutoOutputs.delete(oldest)
    }
  }

  function clearWatchTimersForRoute(routeId) {
    const prefix = `${routeId}::`
    for (const [k, timer] of watchDebounceTimers.entries()) {
      if (k.startsWith(prefix)) {
        clearTimeout(timer)
        watchDebounceTimers.delete(k)
      }
    }
  }

  function closeWatcherForRoute(routeId) {
    clearWatchTimersForRoute(routeId)
    const entry = activeWatchers.get(routeId)
    if (entry && entry.watcher) {
      try {
        entry.watcher.close()
      } catch {
        /* best effort */
      }
    }
    activeWatchers.delete(routeId)
  }

  function closeWatchersForToaster(toasterId) {
    for (const [routeId, entry] of Array.from(activeWatchers.entries())) {
      if (entry && entry.toasterId === toasterId) {
        closeWatcherForRoute(routeId)
      }
    }
  }

  async function captureFolderBaseline(folderPath) {
    const sigs = []
    let dirents = []
    try {
      dirents = await fsp.readdir(folderPath, { withFileTypes: true })
    } catch {
      return []
    }
    for (const dirent of dirents) {
      if (!dirent.isFile()) continue
      const full = path.join(folderPath, dirent.name)
      const st = await fsp.stat(full).catch(() => null)
      if (!st || !st.isFile()) continue
      sigs.push(fileBaselineSignature(dirent.name, st.size, st.mtimeMs))
    }
    return sigs
  }

  async function tripCircuitBreaker(toaster, route, filePath, chainDepth) {
    if (!toaster || !route) return
    const ts = now()
    route.enabled = false
    route.tripped = true
    route.pausedReason = `熔断：连续串联达到 ${chainDepth} 跳上限`
    route.updatedAt = ts
    toaster.updatedAt = ts
    closeWatcherForRoute(route.id)
    pushNotificationRecord({
      toasterId: toaster.id,
      toasterName: toaster.name,
      toasterIcon: toaster.icon,
      toasterColor: toaster.color,
      workspaceKey: route.workspaceKey,
      workspacePath: route.workspacePath,
      routeId: route.id,
      routeFolderPath: route.folderPath,
      kind: 'circuit-breaker',
      level: 'error',
      title: `⚠️ 熔断暂停：${toaster.name}`,
      body: `检测到文件「${path.basename(String(filePath || ''))}」已连续串联 ${chainDepth} 跳（达到安全上限 ${MAX_CHAIN_DEPTH} 跳），已自动暂停目录「${route.folderPath}」的自动监听以防止死循环。请检查路径路由后手动恢复监听。`,
      muted: false,
      toastEnabled: true,
    })
    bumpRevision()
    await Promise.all([persistRuntimeState(), persistBatches()])
    onLog({
      event: 'toaster-circuit-breaker',
      toasterId: toaster.id,
      routeId: route.id,
      folderPath: route.folderPath,
      filePath,
      chainDepth,
    })
  }

  async function processWatchedFile(toasterId, routeId, filePath, options = {}) {
    if (disposed || !isActive()) return false
    const found = findWatchRoute({ routeId, toasterId })
    if (!found) return false
    const { toaster, route } = found
    if (toaster.archived || route.hidden || !route.enabled || route.tripped) return false
    if (normalizeSlashPath(path.dirname(filePath)) !== route.folderKey) return false

    const normFile = normalizeSlashPath(filePath)
    if (!normFile) return false
    const flightKey = `${toaster.id}::${route.id}::${normFile}`
    if (inFlightWatchedFiles.has(flightKey)) return false
    inFlightWatchedFiles.add(flightKey)

    try {
      let st = null
      try {
        st = await fsp.stat(filePath)
      } catch {
        return false
      }
      if (!st || !st.isFile() || (Number(st.size) || 0) <= 0) return false
      if (!matchesFileFilter(filePath, st.size, toaster.fileFilter)) return false

      pruneRecentAutoOutputs()
      const origin = recentAutoOutputs.get(normFile) || null
      if (origin && origin.sourceToasterId === toaster.id) {
        onLog({
          event: 'toaster-watch-skip-self-output',
          toasterId: toaster.id,
          routeId: route.id,
          filePath,
        })
        return false
      }
      const chainDepth = origin ? Number(origin.chainDepth) || 0 : 0
      if (chainDepth >= MAX_CHAIN_DEPTH) {
        await tripCircuitBreaker(toaster, route, filePath, chainDepth)
        return false
      }

      let hash = ''
      try {
        hash = await computeFileContentHash(filePath)
      } catch {
        return false
      }
      if (!hash) return false
      if (findLedgerMatch(toaster.id, hash, toaster.versionHash)) return false
      if (isHashActiveForToaster(toaster.id, hash)) return false

      const item = {
        path: filePath,
        name: path.basename(filePath),
        size: Number(st.size) || 0,
        mtime: Number(st.mtimeMs) || 0,
        hash,
        folderGroupId: null,
        folderName: null,
        folderPath: route.folderPath,
      }
      route.lastTriggeredAt = now()
      await persistRuntimeState()
      const triggerSource =
        options && typeof options.triggerSource === 'string' && options.triggerSource ? options.triggerSource : 'watch'
      const res = await enqueue({
        toasterId: toaster.id,
        routeId: route.id,
        routeFolderPath: route.folderPath,
        items: [item],
        folderGroups: [],
        workspacePath: route.workspacePath || path.dirname(route.folderPath),
        workspaceKey: route.workspaceKey || normalizeWorkspaceKey(path.dirname(route.folderPath)),
        dedupAction: 'skip',
        triggerSource,
        chainDepth,
      })
      return Boolean(res && res.ok && !res.skippedAll && (Number(res.enqueuedJobs) > 0 || Boolean(res.batch)))
    } finally {
      inFlightWatchedFiles.delete(flightKey)
    }
  }

  function beginInAppWrite(dirs) {
    const list = Array.isArray(dirs) ? dirs : dirs ? [dirs] : []
    const keys = []
    for (const dir of list) {
      const key = normalizeSlashPath(dir)
      if (!key) continue
      suppressedWatchDirs.set(key, (suppressedWatchDirs.get(key) || 0) + 1)
      keys.push(key)
    }
    return keys
  }

  function endInAppWrite(dirs) {
    const list = Array.isArray(dirs) ? dirs : dirs ? [dirs] : []
    for (const dir of list) {
      const key = normalizeSlashPath(dir)
      if (!key) continue
      const cur = suppressedWatchDirs.get(key) || 0
      if (cur <= 1) suppressedWatchDirs.delete(key)
      else suppressedWatchDirs.set(key, cur - 1)
    }
  }

  function scheduleWatchedFile(toaster, route, filePath) {
    if (disposed || !isActive() || !toaster || !route || toaster.archived || route.hidden || !route.enabled) return
    if (route.folderKey && (suppressedWatchDirs.get(route.folderKey) || 0) > 0) return
    const fileKey = normalizeSlashPath(filePath)
    if (!fileKey) return
    const timerKey = `${route.id}::${fileKey}`
    const prev = watchDebounceTimers.get(timerKey)
    if (prev) clearTimeout(prev)
    const timer = setTimeout(() => {
      watchDebounceTimers.delete(timerKey)
      processWatchedFile(toaster.id, route.id, filePath).catch((error) => {
        onLog({
          event: 'toaster-watch-file-error',
          toasterId: toaster.id,
          routeId: route.id,
          message: String((error && error.message) || error).slice(0, 160),
        })
      })
    }, watchDebounceMs)
    if (typeof timer.unref === 'function') timer.unref()
    watchDebounceTimers.set(timerKey, timer)
  }

  function isMissingPathError(error) {
    const code = error && error.code
    return code === 'ENOENT' || code === 'ENOTDIR'
  }

  async function pauseWatchRouteMissing(toaster, route, reason = '监听目录不存在，已自动暂停') {
    if (!toaster || !route) return false
    const cleanReason = String(reason || '监听目录不存在，已自动暂停').slice(0, 160)
    if (!route.enabled && route.pausedReason === cleanReason) {
      closeWatcherForRoute(route.id)
      return false
    }
    const ts = now()
    route.enabled = false
    route.pausedReason = cleanReason
    route.updatedAt = ts
    toaster.updatedAt = ts
    closeWatcherForRoute(route.id)
    await saveSingleToasterConfig(toaster)
    await persistRuntimeState()
    bumpRevision()
    onLog({
      event: 'toaster-watch-auto-paused',
      toasterId: toaster.id,
      routeId: route.id,
      folderPath: route.folderPath,
      reason: cleanReason,
    })
    return true
  }

  function startWatcherForRoute(toaster, route) {
    if (disposed || !isActive() || !toaster || !route || !route.folderPath) return
    if (toaster.archived || route.hidden || !route.enabled || route.tripped) {
      closeWatcherForRoute(route.id)
      return
    }
    const existing = activeWatchers.get(route.id)
    if (existing && existing.folderKey === route.folderKey && existing.toasterId === toaster.id) return
    closeWatcherForRoute(route.id)
    const watchedToasterId = toaster.id
    const watchedRouteId = route.id
    const watchedFolderPath = route.folderPath
    const watchedFolderKey = route.folderKey
    try {
      const watcher = watchFactory(route.folderPath, { persistent: false }, (_eventType, rawFilename) => {
        if (disposed || !rawFilename) return
        const name = String(rawFilename)
        // Strict single-level watch: ignore nested subdirectories.
        if (name.includes('/') || name.includes('\\')) return
        const fullPath = path.join(route.folderPath, name)
        scheduleWatchedFile(toaster, route, fullPath)
      })
      if (watcher && typeof watcher.on === 'function') {
        watcher.on('error', (error) => {
          onLog({
            event: 'toaster-watch-error',
            toasterId: watchedToasterId,
            routeId: watchedRouteId,
            folderPath: watchedFolderPath,
            message: String((error && error.message) || error).slice(0, 160),
          })
          if (disposed) return
          fsp
            .stat(watchedFolderPath)
            .then((st) => {
              if (st && st.isDirectory()) return
              const live = findWatchRoute({ routeId: watchedRouteId, toasterId: watchedToasterId })
              if (live && live.route.enabled && live.route.folderKey === watchedFolderKey) {
                return pauseWatchRouteMissing(live.toaster, live.route, '监听目录不存在，已自动暂停')
              }
            })
            .catch((statErr) => {
              if (!isMissingPathError(statErr)) return
              const live = findWatchRoute({ routeId: watchedRouteId, toasterId: watchedToasterId })
              if (live && live.route.enabled && live.route.folderKey === watchedFolderKey) {
                return pauseWatchRouteMissing(live.toaster, live.route, '监听目录不存在，已自动暂停')
              }
            })
            .catch(() => {})
        })
      }
      activeWatchers.set(route.id, {
        watcher,
        toasterId: toaster.id,
        routeId: route.id,
        folderPath: route.folderPath,
        folderKey: route.folderKey,
      })
    } catch (error) {
      onLog({
        event: 'toaster-watch-start-error',
        toasterId: watchedToasterId,
        routeId: watchedRouteId,
        folderPath: watchedFolderPath,
        message: String((error && error.message) || error).slice(0, 160),
      })
      if (isMissingPathError(error) && !disposed) {
        pauseWatchRouteMissing(toaster, route, '监听目录不存在，已自动暂停').catch(() => {})
      }
    }
  }

  function syncAllWatchers() {
    const validRouteIds = new Set()
    for (const toaster of toasters) {
      if (!toaster || toaster.archived) continue
      for (const route of Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []) {
        if (route && !route.hidden && route.enabled && !route.tripped && route.folderPath) {
          validRouteIds.add(route.id)
          startWatcherForRoute(toaster, route)
        }
      }
    }
    for (const routeId of Array.from(activeWatchers.keys())) {
      if (!validRouteIds.has(routeId)) closeWatcherForRoute(routeId)
    }
  }

  async function checkWatchRoutesHealth() {
    if (disposed || !isActive() || !initialized) return 0
    const ts = now()
    const dirtyToasters = new Map()
    let pausedCount = 0
    for (const toaster of toasters.slice()) {
      if (!toaster || toaster.archived) continue
      for (const route of Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []) {
        if (!route || route.hidden || !route.enabled || route.tripped || !route.folderPath) continue
        let missing = false
        try {
          const st = await fsp.stat(route.folderPath)
          if (!st || !st.isDirectory()) missing = true
        } catch (error) {
          if (isMissingPathError(error)) missing = true
        }
        if (!missing) continue
        route.enabled = false
        route.pausedReason = '监听目录不存在，已自动暂停'
        route.updatedAt = ts
        toaster.updatedAt = ts
        closeWatcherForRoute(route.id)
        dirtyToasters.set(toaster.id, toaster)
        pausedCount += 1
        onLog({
          event: 'toaster-watch-auto-paused',
          toasterId: toaster.id,
          routeId: route.id,
          folderPath: route.folderPath,
          reason: route.pausedReason,
        })
      }
    }
    if (dirtyToasters.size > 0) {
      for (const dirty of dirtyToasters.values()) {
        await saveSingleToasterConfig(dirty)
      }
      await persistRuntimeState()
      bumpRevision()
    }
    return pausedCount
  }

  async function scanWatchRoute(toaster, route, options = {}) {
    if (disposed || !isActive() || !toaster || !route || !route.folderPath) {
      return { ok: false, enqueuedJobs: 0, skippedExisting: 0 }
    }
    const backfill = Boolean(options.backfill)
    if (!backfill && (toaster.archived || route.hidden || !route.enabled || route.tripped)) {
      return { ok: true, enqueuedJobs: 0, skippedExisting: 0 }
    }
    let dirents = []
    try {
      dirents = await fsp.readdir(route.folderPath, { withFileTypes: true })
    } catch (error) {
      const missing = isMissingPathError(error)
      if (missing && route.enabled) {
        await pauseWatchRouteMissing(toaster, route, '监听目录不存在，已自动暂停')
      }
      return {
        ok: false,
        missing,
        error: `无法读取监听目录：${String((error && error.message) || error)}`,
        enqueuedJobs: 0,
      }
    }

    const baselineSet =
      !backfill && route.mode === 'incremental' && Array.isArray(route.baselineFiles)
        ? new Set(route.baselineFiles)
        : null

    pruneRecentAutoOutputs()
    const freshItems = []
    let skippedExisting = 0
    let maxDepth = 0

    for (const dirent of dirents) {
      if (!dirent.isFile()) continue
      const fullPath = path.join(route.folderPath, dirent.name)
      const st = await fsp.stat(fullPath).catch(() => null)
      if (!st || !st.isFile() || (Number(st.size) || 0) <= 0) continue
      if (!matchesFileFilter(fullPath, st.size, toaster.fileFilter)) continue

      if (baselineSet) {
        const sig = fileBaselineSignature(dirent.name, st.size, st.mtimeMs)
        if (baselineSet.has(sig)) {
          skippedExisting += 1
          continue
        }
      }

      const origin = recentAutoOutputs.get(normalizeSlashPath(fullPath)) || null
      if (origin && origin.sourceToasterId === toaster.id) {
        skippedExisting += 1
        continue
      }
      const depth = origin ? Number(origin.chainDepth) || 0 : 0
      if (depth >= MAX_CHAIN_DEPTH) {
        await tripCircuitBreaker(toaster, route, fullPath, depth)
        return { ok: false, tripped: true, enqueuedJobs: 0, skippedExisting }
      }
      if (depth > maxDepth) maxDepth = depth

      let hash = ''
      try {
        hash = await computeFileContentHash(fullPath)
      } catch {
        continue
      }
      if (!hash) continue
      if (findLedgerMatch(toaster.id, hash, toaster.versionHash) || isHashActiveForToaster(toaster.id, hash)) {
        skippedExisting += 1
        continue
      }
      freshItems.push({
        path: fullPath,
        name: dirent.name,
        size: Number(st.size) || 0,
        mtime: Number(st.mtimeMs) || 0,
        hash,
        folderGroupId: null,
        folderName: null,
        folderPath: route.folderPath,
      })
    }

    route.lastScanAt = now()
    if (freshItems.length > 0) {
      route.lastTriggeredAt = now()
    }
    await persistRuntimeState()
    if (freshItems.length === 0) {
      return { ok: true, enqueuedJobs: 0, skippedExisting }
    }

    const res = await enqueue({
      toasterId: toaster.id,
      routeId: route.id,
      routeFolderPath: route.folderPath,
      items: freshItems,
      folderGroups: [],
      workspacePath: route.workspacePath || path.dirname(route.folderPath),
      workspaceKey: route.workspaceKey || normalizeWorkspaceKey(path.dirname(route.folderPath)),
      dedupAction: 'skip',
      triggerSource: backfill ? 'backfill' : 'startup-scan',
      chainDepth: maxDepth,
    })
    return {
      ok: Boolean(res && res.ok),
      enqueuedJobs: (res && res.enqueuedJobs) || 0,
      skippedExisting,
      batch: res && res.batch,
    }
  }

  async function scanFolderInstance(toasterOrRoute, maybeRouteOrOptions, maybeOptions) {
    if (maybeRouteOrOptions && typeof maybeRouteOrOptions === 'object' && maybeRouteOrOptions.folderPath) {
      return scanWatchRoute(toasterOrRoute, maybeRouteOrOptions, maybeOptions || {})
    }
    const opts = maybeRouteOrOptions && typeof maybeRouteOrOptions === 'object' ? maybeRouteOrOptions : {}
    const toaster =
      typeof toasterOrRoute === 'string'
        ? findToaster(toasterOrRoute)
        : toasterOrRoute && toasterOrRoute.id
          ? findToaster(toasterOrRoute.id) || toasterOrRoute
          : null
    if (!toaster) return { ok: false, enqueuedJobs: 0, skippedExisting: 0 }
    const routes = Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []
    const targetRoute = opts.routeId
      ? routes.find((r) => r && r.id === opts.routeId)
      : routes.find((r) => r && !r.hidden)
    if (!targetRoute) return { ok: false, enqueuedJobs: 0, skippedExisting: 0 }
    return scanWatchRoute(toaster, targetRoute, opts)
  }

  function recordAutoOutput(filePath, chainDepth, sourceToasterId, sourceRouteId = '') {
    pruneRecentAutoOutputs()
    const normFile = normalizeSlashPath(filePath)
    if (!normFile) return
    recentAutoOutputs.set(normFile, {
      chainDepth: Number(chainDepth) || 1,
      sourceToasterId: String(sourceToasterId || ''),
      sourceRouteId: String(sourceRouteId || ''),
      recordedAt: now(),
    })
    const parentKey = normalizeSlashPath(path.dirname(filePath))
    if (!parentKey) return
    for (const toaster of toasters) {
      if (!toaster || toaster.archived) continue
      for (const route of Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []) {
        if (!route || route.hidden || !route.enabled || route.tripped) continue
        if (route.folderKey === parentKey) {
          scheduleWatchedFile(toaster, route, filePath)
        }
      }
    }
  }

  async function enqueueEventJob(toaster, options = {}) {
    if (!toaster) return { ok: false, error: '未找到指定面包机' }
    const triggerSource = String(options.triggerSource || 'manual')
    if (triggerSource !== 'manual' && hasActiveJobForToaster(toaster.id)) {
      return { ok: true, skippedBusy: true, enqueuedJobs: 0, revision }
    }
    const ts = now()
    const batchId = `batch-${ts.toString(36)}-${crypto.randomUUID().slice(0, 6)}`
    const workspacePath = String(options.workspacePath || '').trim()
    const workspaceKey = normalizeWorkspaceKey(options.workspaceKey || workspacePath || '')
    const dateStr = localDateKey(ts)
    const timeStr = new Date(ts).toTimeString().slice(0, 5)
    const label = `${toaster.name} · ${dateStr} ${timeStr}`
    const job = {
      id: `job-${crypto.randomUUID().slice(0, 10)}`,
      batchId,
      toasterId: toaster.id,
      routeId: null,
      routeFolderPath: '',
      status: 'queued',
      label,
      inputs: [],
      fingerprint: '',
      folderGroupId: null,
      folderName: null,
      folderPath: null,
      triggerSource,
      chainDepth: 0,
      silent: false,
      sessionId: null,
      pendingInput: null,
      error: null,
      outputs: [],
      createdAt: ts,
      updatedAt: ts,
    }
    const batch = {
      id: batchId,
      toasterId: toaster.id,
      toasterName: toaster.name,
      routeId: null,
      routeFolderPath: '',
      workspaceKey,
      workspacePath,
      batchMode: toaster.batchMode,
      triggerSource,
      folderGroups: [],
      status: 'running',
      jobs: [job],
      createdAt: ts,
      updatedAt: ts,
    }
    toaster.scheduleState = Object.assign({}, toaster.scheduleState || {}, {
      lastRunAt: ts,
      lastDailyKey:
        triggerSource === 'daily-open' ? dateStr : (toaster.scheduleState && toaster.scheduleState.lastDailyKey) || '',
    })
    batches.push(batch)
    bumpRevision()
    await Promise.all([persistRuntimeState(), persistBatches()])
    pumpToaster(toaster.id)
    return { ok: true, batch, job, enqueuedJobs: 1, revision }
  }

  async function checkEventSchedules() {
    if (disposed || !isActive()) return 0
    const ts = now()
    const today = localDateKey(ts)
    let triggered = 0
    for (const toaster of toasters.slice()) {
      if (!toaster || toaster.archived || toaster.inputMode !== 'event') continue
      if (hasActiveJobForToaster(toaster.id)) continue
      const trig = toaster.trigger || {}
      if (trig.paused) continue
      const sched = toaster.scheduleState || {}
      const wantsDaily = trig.kind === 'daily-open' || Boolean(trig.dailyOnOpen)
      const wantsInterval = trig.kind === 'interval' && Number(trig.intervalMinutes) > 0
      if (wantsDaily && sched.lastDailyKey !== today) {
        const res = await enqueueEventJob(toaster, { triggerSource: 'daily-open' })
        if (res && res.enqueuedJobs > 0) triggered += 1
        continue
      }
      if (wantsInterval) {
        const effectiveMin = Math.max(Number(trig.intervalMinutes) || 0, Number(trig.cooldownMinutes) || 0)
        const intervalMs = Math.max(1, effectiveMin) * 60 * 1000
        if (ts - (Number(sched.lastRunAt) || 0) >= intervalMs) {
          const res = await enqueueEventJob(toaster, { triggerSource: 'interval' })
          if (res && res.enqueuedJobs > 0) triggered += 1
        }
      }
    }
    return triggered
  }

  function startScheduler() {
    if (schedulerTimer || disposed || !autoStartBackground) return
    schedulerTimer = setInterval(() => {
      checkEventSchedules().catch((error) => {
        onLog({
          event: 'toaster-scheduler-error',
          message: String((error && error.message) || error).slice(0, 160),
        })
      })
      checkWatchRoutesHealth().catch((error) => {
        onLog({
          event: 'toaster-watch-health-error',
          message: String((error && error.message) || error).slice(0, 160),
        })
      })
    }, schedulerTickMs)
    if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref()
  }

  async function ensureInit() {
    if (initialized) return
    if (initPromise) return initPromise
    initPromise = (async () => {
      // Wipe any orphan ephemeral test-run directories left from a previous crash/restart.
      await fsp.rm(store.testRunsRoot, { recursive: true, force: true }).catch(() => {})

      const [pData, rData, dData, lData, bData] = await Promise.all([
        store.readPlacements(),
        store.readRuntimeState(),
        store.readDock(),
        store.readLedger(),
        store.readBatches(),
      ])
      const loaded = await store.loadToasters({ placements: pData, runtimeState: rData, batches: bData })
      toasters = loaded.toasters || []
      placements = loaded.placements || pData
      const effectiveBatchesData = loaded.migratedBatches || bData
      dock = {
        global: Array.isArray(dData && dData.global) ? dData.global : [],
        history: Array.isArray(dData && dData.history) ? dData.history : [],
        workspaces: {},
      }
      if (dData && dData.migrated) {
        dock = await store.writeDock(dock)
      }
      ledger = lData
      batches = effectiveBatchesData.batches || []
      notifications = effectiveBatchesData.notifications || []
      seenByToaster = effectiveBatchesData.seenByToaster || {}
      promotedSessions = effectiveBatchesData.promotedSessions || {}
      legacySessionsSweptAt = Number(effectiveBatchesData.legacySessionsSweptAt) || 0
      legacySessionsSweepVersion = Number(effectiveBatchesData.legacySessionsSweepVersion) || 0

      // Crash/restart recovery: mark unfinished jobs interrupted (never auto-rerun) & reclaim disposable sessions.
      let recovered = false
      const interruptedSids = []
      for (const batch of batches) {
        if (!batch || !Array.isArray(batch.jobs)) continue
        for (const job of batch.jobs) {
          if (job && (job.status === 'running' || job.status === 'queued' || job.status === 'pending')) {
            job.status = 'interrupted'
            job.error = '应用重启前任务未完成，可点击继续运行'
            job.updatedAt = now()
            if (job.sessionId) interruptedSids.push(job.sessionId)
            recovered = true
          }
        }
        recomputeBatchStatus(batch)
      }
      if (recovered) await persistBatches()
      if (interruptedSids.length > 0) {
        await cleanupUnreferencedSessions(interruptedSids, 'restart-interrupted').catch(() => {})
      }
      initialized = true

      if (legacySessionsSweepVersion < LEGACY_SWEEP_VERSION && !disposed) {
        await sweepLegacyToasterSessions().catch(() => {})
      }

      if (autoStartBackground && isActive() && !disposed) {
        syncAllWatchers()
        const activePairs = []
        for (const toaster of toasters) {
          if (!toaster || toaster.archived) continue
          for (const route of Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []) {
            if (route && !route.hidden && route.enabled && !route.tripped && route.folderPath) {
              activePairs.push({ toaster, route })
            }
          }
        }
        if (activePairs.length > 0) {
          await Promise.allSettled(
            activePairs.map(({ toaster, route }) => scanWatchRoute(toaster, route, { backfill: false })),
          )
        }
        await checkEventSchedules().catch(() => {})
        startScheduler()
      }
    })().catch((err) => {
      initPromise = null
      throw err
    })
    return initPromise
  }

  function assertEnabled() {
    if (!isActive()) {
      return { ok: false, disabled: true, error: '面包机组件未启用' }
    }
    return null
  }

  function findJob(jobId) {
    for (const batch of batches) {
      for (const job of batch.jobs || []) {
        if (job && job.id === jobId) return { batch, job }
      }
    }
    return null
  }

  function recomputeBatchStatus(batch) {
    const jobs = Array.isArray(batch.jobs) ? batch.jobs : []
    if (jobs.length === 0) {
      batch.status = 'done'
      return
    }
    const hasPending = jobs.some((j) => j.status === 'pending')
    const hasRunning = jobs.some((j) => j.status === 'running')
    const hasQueued = jobs.some((j) => j.status === 'queued')
    const hasInterrupted = jobs.some((j) => j.status === 'interrupted')
    const hasError = jobs.some((j) => j.status === 'error')
    const allDoneOrSkipped = jobs.every((j) => j.status === 'done' || j.status === 'cancelled')
    if (hasPending) batch.status = 'pending'
    else if (hasRunning || hasQueued) batch.status = 'running'
    else if (hasInterrupted) batch.status = 'interrupted'
    else if (hasError) batch.status = 'error'
    else if (allDoneOrSkipped) batch.status = 'done'
    else batch.status = 'done'
    batch.updatedAt = now()
  }

  function buildActiveSummary() {
    const byToaster = {}
    let totalActive = 0
    for (const toaster of toasters) {
      let running = 0
      let queued = 0
      let pending = 0
      let doneJobs = 0
      let totalInActiveBatches = 0
      let errorJobs = 0
      let interruptedJobs = 0
      let activeBatchCount = 0
      let unreadOutputs = 0
      let totalOutputs = 0
      let unreadNotifications = 0
      let totalNotifications = 0
      let lastActivityAt = Number(toaster.lastActivityAt) || 0
      let oldestRunningJob = null
      const seenAt = Number(seenByToaster[toaster.id]) || 0

      for (const batch of batches) {
        if (!batch || batch.toasterId !== toaster.id) continue
        const jobs = Array.isArray(batch.jobs) ? batch.jobs : []
        const batchActive = jobs.some((j) => j.status === 'running' || j.status === 'queued' || j.status === 'pending')
        if (batchActive) {
          activeBatchCount += 1
          totalInActiveBatches += jobs.length
          for (const j of jobs) {
            if (j.status === 'done') doneJobs += 1
          }
        }
        for (const j of jobs) {
          const jTs = Number(j.updatedAt || j.completedAt || j.startedAt || j.createdAt) || 0
          if (jTs > lastActivityAt && j.status !== 'cancelled') lastActivityAt = jTs
          if (j.status === 'running') {
            running += 1
            const jStart = Number(j.startedAt || j.createdAt) || 0
            if (!oldestRunningJob || jStart < (Number(oldestRunningJob.startedAt || oldestRunningJob.createdAt) || 0)) {
              oldestRunningJob = j
            }
          } else if (j.status === 'queued') {
            queued += 1
          } else if (j.status === 'pending') {
            pending += 1
          } else if (j.status === 'error') {
            errorJobs += 1
          } else if (j.status === 'interrupted') {
            interruptedJobs += 1
          }
          for (const out of Array.isArray(j.outputs) ? j.outputs : []) {
            if (!out || out.status === 'trashed' || out.status === 'moved' || out.status === 'dismissed') continue
            if (!out.path || !existsSync(out.path)) continue
            totalOutputs += 1
            const outTs = Number(out.createdAt) || 0
            if (outTs > seenAt) unreadOutputs += 1
            if (outTs > lastActivityAt) lastActivityAt = outTs
          }
        }
      }

      for (const notif of notifications) {
        if (!notif || notif.toasterId !== toaster.id) continue
        totalNotifications += 1
        const nTs = Number(notif.createdAt) || 0
        if (nTs > lastActivityAt) lastActivityAt = nTs
        if (!notif.read && nTs > seenAt) {
          unreadNotifications += 1
        }
      }

      const remaining = running + queued + pending
      totalActive += remaining
      const deliveryMode = toaster.deliveryMode || 'file'
      const unreadTotal =
        deliveryMode === 'notification'
          ? unreadNotifications
          : deliveryMode === 'file'
            ? unreadOutputs
            : unreadOutputs + unreadNotifications

      const routes = (Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []).filter((r) => r && !r.hidden)
      const trippedRoute = routes.find((r) => r.tripped) || null
      const activeRoutes = routes.filter((r) => r.enabled && !r.tripped)
      const watchStatus =
        routes.length === 0 ? null : trippedRoute ? 'tripped' : activeRoutes.length > 0 ? 'watching' : 'paused'

      const trig = toaster.trigger || {}
      const hasAutoSchedule =
        toaster.inputMode === 'event' &&
        (trig.kind === 'daily-open' || trig.kind === 'interval' || Boolean(trig.dailyOnOpen))
      const scheduleStatus = hasAutoSchedule ? (trig.paused ? 'paused' : 'scheduled') : null

      let status = 'idle'
      if (pending > 0) status = 'pending'
      else if (running > 0 || queued > 0) status = 'running'
      else if (watchStatus === 'tripped') status = 'tripped'
      else if (errorJobs > 0) status = 'error'
      else if (interruptedJobs > 0) status = 'interrupted'
      else if (watchStatus === 'paused' || scheduleStatus === 'paused') status = 'paused'

      byToaster[toaster.id] = {
        status,
        running,
        queued,
        pending,
        remaining,
        doneInActive: doneJobs,
        totalInActive: totalInActiveBatches,
        queuedBatches: Math.max(0, activeBatchCount - 1),
        activeBatches: activeBatchCount,
        errorJobs,
        interruptedJobs,
        cancelledWithSession: 0,
        unreadOutputs,
        totalOutputs,
        totalTrayOutputs: totalOutputs,
        unreadNotifications,
        totalNotifications,
        unreadTotal,
        lastActivityAt,
        dismissedTopbarAt: Number(toaster.dismissedTopbarAt) || 0,
        oldestRunningJobId: oldestRunningJob ? oldestRunningJob.id : null,
        oldestRunningSessionId: oldestRunningJob ? oldestRunningJob.sessionId || null : null,
        liveSnippet: oldestRunningJob && oldestRunningJob.liveSnippet ? String(oldestRunningJob.liveSnippet) : '',
        watchStatus,
        watchRouteCount: routes.length,
        activeWatchRouteCount: activeRoutes.length,
        scheduleStatus,
        schedulePaused: Boolean(hasAutoSchedule && trig.paused),
        stashed: !hasAnyVisibleSurface(toaster),
        pausedReason: trippedRoute ? trippedRoute.pausedReason || '' : '',
        tripped: Boolean(trippedRoute),
      }
    }
    return { totalActive, byToaster }
  }

  async function enrichDockItems(items) {
    const keptEnriched = []
    const rawKept = []
    let pruned = false
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || !item.path) {
        pruned = true
        continue
      }
      let exists = false
      let dir = Boolean(item.dir)
      let size = 0
      let mtime = 0
      try {
        const st = await fsp.stat(item.path)
        exists = true
        dir = st.isDirectory()
        size = Number(st.size) || 0
        mtime = Number(st.mtimeMs) || 0
      } catch (error) {
        if (isMissingPathError(error)) {
          pruned = true
          continue
        }
        exists = false
      }
      rawKept.push(item)
      keptEnriched.push(Object.assign({}, item, { exists, dir, size, mtime }))
    }
    return { items: keptEnriched, rawKept, pruned }
  }

  async function resolveLiveDockSnapshot() {
    const [globalRes, historyRes] = await Promise.all([enrichDockItems(dock.global), enrichDockItems(dock.history)])
    const activeKeys = new Set(globalRes.items.map((it) => normalizeSlashPath(it.path)).filter(Boolean))
    const filteredRawHistory = historyRes.rawKept.filter((it) => !activeKeys.has(normalizeSlashPath(it.path)))
    const filteredVisibleHistory = historyRes.items
      .filter((it) => !activeKeys.has(normalizeSlashPath(it.path)))
      .slice(0, DOCK_HISTORY_DISPLAY_LIMIT)
    if (globalRes.pruned || historyRes.pruned || filteredRawHistory.length !== (dock.history || []).length) {
      dock = await store.writeDock({
        global: globalRes.rawKept,
        history: filteredRawHistory,
        workspaces: {},
      })
      bumpRevision()
    }
    return {
      global: globalRes.items,
      history: filteredVisibleHistory,
    }
  }

  function buildWatchersSummary() {
    const out = []
    for (const toaster of toasters) {
      if (!toaster || toaster.archived) continue
      for (const route of Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []) {
        if (!route || route.hidden || !route.folderPath) continue
        out.push({
          id: route.id,
          routeId: route.id,
          toasterId: toaster.id,
          name: toaster.name,
          icon: toaster.icon,
          color: toaster.color,
          folderPath: route.folderPath,
          folderKey: route.folderKey,
          workspaceKey: route.workspaceKey,
          workspacePath: route.workspacePath,
          enabled: Boolean(route.enabled),
          tripped: Boolean(route.tripped),
          pausedReason: route.pausedReason || '',
          mode: route.mode || 'incremental',
          outputMode: route.outputMode || 'tray',
          storeDir: route.storeDir || '',
          topbarPinned: Boolean(toaster.topbarPinned),
        })
      }
    }
    return out
  }

  function publicTestRunSnapshot() {
    if (!activeTestRun) return null
    return {
      runId: activeTestRun.runId,
      jobId: activeTestRun.jobId,
      status: activeTestRun.status,
      label: activeTestRun.label,
      toasterName: activeTestRun.toasterName,
      toasterIcon: activeTestRun.toasterIcon,
      toasterColor: activeTestRun.toasterColor,
      deliveryMode: activeTestRun.deliveryMode,
      outputMode: activeTestRun.outputMode,
      sessionId: activeTestRun.sessionId || null,
      liveSnippet: activeTestRun.liveSnippet || '',
      pendingInput: activeTestRun.pendingInput || null,
      outputs: Array.isArray(activeTestRun.outputs) ? activeTestRun.outputs.slice() : [],
      notification: activeTestRun.notification || null,
      silent: Boolean(activeTestRun.silent),
      error: activeTestRun.error || null,
      startedAt: activeTestRun.startedAt,
      completedAt: activeTestRun.completedAt || 0,
    }
  }

  async function cleanupTestRun() {
    const prev = activeTestRun
    activeTestRun = null
    if (testRunAbortController) {
      try {
        testRunAbortController.abort()
      } catch {
        /* best effort */
      }
      testRunAbortController = null
    }
    if (prev) {
      const pathsToRemove = [
        store.testRunDir(prev.runId),
        prev.runDir,
        store.internalRunDir(prev.jobId, { isTestRun: true }),
        store.jobRunDir(prev.jobId),
      ].filter(Boolean)
      await disposeDisposableSession(prev.sessionId, {
        reason: 'test-run-cleanup',
        runDirs: pathsToRemove,
        clearFromBatches: false,
      })
      bumpRevision()
    }
  }

  async function getState(payload = {}) {
    const blocked = assertEnabled()
    if (blocked) return blocked
    await ensureInit()
    if (legacySessionsSweepVersion < LEGACY_SWEEP_VERSION && !disposed && !legacySweepInFlight) {
      sweepLegacyToasterSessions().catch(() => {})
    }
    const since = Number(payload.sinceRevision)
    if (Number.isFinite(since) && since > 0 && since === revision) {
      return { ok: true, enabled: true, unchanged: true, revision, completedSeq, notificationSeq }
    }
    const wsKey = normalizeWorkspaceKey(payload.dockKey || payload.workspaceKey || payload.workspacePath || '')
    const liveDock = await resolveLiveDockSnapshot()
    return {
      ok: true,
      enabled: true,
      unchanged: false,
      revision,
      completedSeq,
      notificationSeq,
      toasters: toasters.slice(),
      templates: toasters.slice(),
      instances: toasters.slice(),
      watchers: buildWatchersSummary(),
      placements: {
        byWorkspace: placements.byWorkspace,
        railPrefs: placements.railPrefs,
      },
      dock: {
        global: liveDock.global,
        history: liveDock.history,
        workspace: [],
        byWorkspace: {},
        workspaceKey: wsKey,
      },
      batches: batches.slice().reverse(),
      notifications: notifications.slice(-80).reverse(),
      lastCompletedBatch,
      lastLiveNotification,
      promotedSessions: Object.assign({}, promotedSessions),
      activeSummary: buildActiveSummary(),
      testRun: publicTestRunSnapshot(),
      toastersRoot: store.toastersRoot,
    }
  }

  /**
   * Re-traverse `<DATA_DIR>/toaster/toasters/<cardDir>/toaster.json` on demand without restarting:
   * - Preserves live + on-disk volatile runtime state (`baselineFiles`, scan/trigger timestamps, `scheduleState`).
   * - Validates the unified watch pipeline DAG BEFORE committing; rejects cycles leaving memory & watchers intact.
   * - Never auto-seeds `DEFAULT_PAPER_TOASTER` when disk is intentionally empty.
   * - Never rewrites any card's `toaster.json`; syncs watchers and prunes removed IDs from layout/runtime state.
   */
  async function reloadConfigs() {
    const blocked = assertEnabled()
    if (blocked) return blocked
    await ensureInit()
    const ts = now()

    const [diskPlacements, diskRuntime] = await Promise.all([store.readPlacements(), store.readRuntimeState()])
    const liveRuntime = extractRuntimeStateFromToasters(toasters, { now: ts })
    const mergedRuntime = {
      version: 1,
      updatedAt: ts,
      toasters: Object.assign({}, (diskRuntime && diskRuntime.toasters) || {}, liveRuntime.toasters || {}),
    }

    const loaded = await store.loadToasters({
      placements: diskPlacements,
      runtimeState: mergedRuntime,
      allowSeed: false,
      allowLegacyMigration: false,
      validate: (list) => validateUnifiedPipelineDag(list),
    })

    if (!loaded || loaded.ok === false) {
      const val = (loaded && loaded.validation) || {}
      return {
        ok: false,
        code: val.code || 'RELOAD_VALIDATION_FAILED',
        error: val.reason || '重新扫描配置校验失败，已保留当前有效配置',
        cycle: val.cycle || null,
        warnings: (loaded && loaded.warnings) || [],
      }
    }

    const prevIds = new Set(toasters.map((t) => t && t.id).filter(Boolean))
    const nextList = Array.isArray(loaded.toasters) ? loaded.toasters : []
    const nextIds = new Set(nextList.map((t) => t && t.id).filter(Boolean))
    const added = nextList.filter((t) => t && !prevIds.has(t.id)).map((t) => t.id)
    const removed = Array.from(prevIds).filter((id) => !nextIds.has(id))

    for (const rid of removed) {
      closeWatchersForToaster(rid)
    }

    toasters = nextList
    const nextByWorkspace = Object.assign({}, (diskPlacements && diskPlacements.byWorkspace) || {})
    if (removed.length > 0) {
      const removedSet = new Set(removed)
      for (const key of Object.keys(nextByWorkspace)) {
        const filtered = (nextByWorkspace[key] || []).filter((id) => !removedSet.has(id))
        if (filtered.length > 0) nextByWorkspace[key] = filtered
        else delete nextByWorkspace[key]
      }
    }
    placements = {
      byWorkspace: nextByWorkspace,
      railPrefs: diskPlacements.railPrefs,
      cards: extractPlacementCardsFromToasters(toasters),
    }

    await Promise.all([persistPlacements(), persistRuntimeState()])
    syncAllWatchers()
    bumpRevision()
    if (autoStartBackground && isActive() && !disposed) {
      await checkEventSchedules().catch(() => {})
    }

    return {
      ok: true,
      revision,
      count: toasters.length,
      added,
      removed,
      warnings: loaded.warnings || [],
      toasters: toasters.slice(),
      templates: toasters.slice(),
      instances: toasters.slice(),
      placements: {
        byWorkspace: placements.byWorkspace,
        railPrefs: placements.railPrefs,
      },
      toastersRoot: store.toastersRoot,
      watchers: buildWatchersSummary(),
    }
  }

  async function removeToasterById(toasterId, options = {}) {
    const idx = toasters.findIndex((item) => item && item.id === toasterId)
    if (idx < 0) return { ok: false, error: '未找到要移除的面包机' }
    await control({ op: 'stopToaster', toasterId })
    closeWatchersForToaster(toasterId)

    const removed = toasters[idx]
    let trashedDir = false
    // Safe delete policy (v4): NEVER delete disk files by default.
    // Only move the card's managed output dir to Recycle Bin when explicitly opted-in
    // AND strictly verified inside `<DATA_DIR>/internal-workspace/toaster/` (not root/runs).
    if (options && options.trashManagedDir === true && (await canTrashManagedOutputDirReal(removed, dataDir))) {
      const trash = trashService()
      const trashFn =
        trash && typeof trash.trash === 'function'
          ? trash.trash
          : trash && typeof trash.moveToTrash === 'function'
            ? trash.moveToTrash
            : null
      if (trashFn && removed.outputDir && existsSync(removed.outputDir)) {
        try {
          await trashFn(removed.outputDir)
          trashedDir = true
        } catch {
          trashedDir = false
        }
      }
    }

    const removedSessionIds = []
    for (const batch of batches) {
      if (!batch || batch.toasterId !== toasterId) continue
      for (const job of batch.jobs || []) {
        if (job && job.sessionId) removedSessionIds.push(job.sessionId)
      }
    }
    for (const n of notifications) {
      if (n && n.toasterId === toasterId && n.sessionId) removedSessionIds.push(n.sessionId)
    }
    toasters.splice(idx, 1)
    toasters.forEach((t, i) => {
      if (t) t.order = i
    })
    delete seenByToaster[toasterId]
    batches = batches.filter((b) => !b || b.toasterId !== toasterId)
    notifications = notifications.filter((n) => !n || n.toasterId !== toasterId)
    for (const key of Object.keys(placements.byWorkspace || {})) {
      const nextList = (placements.byWorkspace[key] || []).filter((id) => id !== toasterId)
      if (nextList.length > 0) placements.byWorkspace[key] = nextList
      else delete placements.byWorkspace[key]
    }
    await store.deleteToasterConfig(toasterId)
    await Promise.all([persistPlacements(), persistRuntimeState(), persistBatches()])
    bumpRevision()
    if (removedSessionIds.length > 0) {
      await cleanupUnreferencedSessions(removedSessionIds, 'remove-toaster')
    }
    return {
      ok: true,
      removed,
      trashedDir,
      revision,
      toasters,
      templates: toasters,
      instances: toasters,
      placements,
      watchers: buildWatchersSummary(),
    }
  }

  async function bindWatchRoute(payload = {}) {
    const ts = now()
    const folderPath = String(payload.folderPath || '').trim()
    if (!folderPath) return { ok: false, error: '缺少要监听的文件夹路径' }
    let stat = null
    try {
      stat = await fsp.stat(folderPath)
    } catch {
      return { ok: false, error: '目标文件夹不存在' }
    }
    if (!stat.isDirectory()) return { ok: false, error: '只能将面包机监听绑定到文件夹' }

    const targetId = String(
      payload.toasterId || payload.sourceId || payload.templateId || payload.sourceInstanceId || '',
    ).trim()
    const toasterIdx = toasters.findIndex((t) => t && t.id === targetId)
    if (toasterIdx < 0) return { ok: false, error: '未找到指定面包机' }
    const toaster = toasters[toasterIdx]
    const rawOverrides = payload.overrides && typeof payload.overrides === 'object' ? payload.overrides : {}
    const wsPath = String(payload.workspacePath || path.dirname(folderPath)).trim()
    const wsKey = normalizeWorkspaceKey(payload.workspaceKey || wsPath)
    const watchMode = payload.watchMode === 'backfill' ? 'backfill' : 'incremental'
    const folderKey = normalizeSlashPath(folderPath)
    const desiredOutputMode = rawOverrides.outputMode || payload.outputMode || 'tray'
    const desiredOutputDir =
      rawOverrides.outputDir !== undefined
        ? String(rawOverrides.outputDir || '').trim()
        : payload.outputDir !== undefined
          ? String(payload.outputDir || '').trim()
          : rawOverrides.storeDir !== undefined
            ? String(rawOverrides.storeDir || '').trim()
            : payload.storeDir !== undefined
              ? String(payload.storeDir || '').trim()
              : ''

    const existingRoutes = Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes.slice() : []
    const existingRouteIdx = existingRoutes.findIndex((r) => r && r.folderKey === folderKey)
    const baselineFiles = watchMode === 'incremental' ? await captureFolderBaseline(folderPath) : []
    const nextRoute = sanitizeWatchRoute(
      {
        id:
          (existingRouteIdx >= 0 && existingRoutes[existingRouteIdx].id) ||
          payload.routeId ||
          `route-${crypto.randomUUID().slice(0, 8)}`,
        folderPath,
        folderKey,
        workspaceKey: wsKey,
        workspacePath: wsPath,
        enabled: true,
        tripped: false,
        hidden: false,
        pausedReason: '',
        mode: watchMode,
        outputDir: desiredOutputDir,
        outputMode: desiredOutputDir ? 'store' : desiredOutputMode,
        storeDir: desiredOutputDir,
        baselineAt: ts,
        baselineFiles,
        createdAt: existingRouteIdx >= 0 ? existingRoutes[existingRouteIdx].createdAt : ts,
        updatedAt: ts,
      },
      { now: ts },
    )

    if (existingRouteIdx >= 0) existingRoutes[existingRouteIdx] = nextRoute
    else existingRoutes.push(nextRoute)

    const candidateToaster = sanitizeToaster(
      Object.assign({}, toaster, {
        topbarPinned:
          rawOverrides.topbarPinned !== undefined ? Boolean(rawOverrides.topbarPinned) : toaster.topbarPinned,
        watchRoutes: existingRoutes,
        updatedAt: ts,
      }),
      { fallback: toaster, now: ts, dataDir },
    )
    const nextToasters = toasters.slice()
    nextToasters[toasterIdx] = candidateToaster

    const dagCheck = validateUnifiedPipelineDag(nextToasters)
    if (!dagCheck.ok) {
      return {
        ok: false,
        code: dagCheck.code,
        error: dagCheck.reason,
        cycle: dagCheck.cycle || null,
      }
    }

    if (payload.validateOnly) {
      return { ok: true, route: nextRoute, candidate: candidateToaster }
    }

    toasters[toasterIdx] = candidateToaster
    const savedToaster = await saveSingleToasterConfig(candidateToaster)
    await persistRuntimeState()
    if (rawOverrides.topbarPinned !== undefined) {
      await persistPlacements()
    }
    const savedRoute = savedToaster && savedToaster.watchRoutes.find((r) => r.id === nextRoute.id)
    if (savedToaster && savedRoute) startWatcherForRoute(savedToaster, savedRoute)
    bumpRevision()

    let backfillResult = null
    if (watchMode === 'backfill' && savedToaster && savedRoute) {
      backfillResult = await scanWatchRoute(savedToaster, savedRoute, { backfill: true })
    }
    return {
      ok: true,
      revision,
      route: savedRoute || nextRoute,
      toaster: savedToaster || candidateToaster,
      instance: savedToaster || candidateToaster,
      toasters,
      templates: toasters,
      instances: toasters,
      watchers: buildWatchersSummary(),
      backfill: backfillResult,
    }
  }

  async function saveToaster(payload = {}) {
    const blocked = assertEnabled()
    if (blocked) return blocked
    await ensureInit()
    const op = String(payload.op || 'upsert')
    const ts = now()

    if (op === 'remove' || op === 'removeToaster' || op === 'removeInstance') {
      return removeToasterById(String(payload.id || payload.toasterId || ''), {
        trashManagedDir: payload.trashManagedDir === true,
      })
    }

    if (op === 'reorder' || op === 'reorderInstances' || op === 'reorderTemplates') {
      const idList = Array.isArray(payload.orderedIds) ? payload.orderedIds : payload.orderIds
      if (Array.isArray(idList)) {
        const idToIndex = new Map(idList.map((id, idx) => [String(id), idx]))
        toasters.sort((a, b) => {
          const ai = idToIndex.has(a.id) ? idToIndex.get(a.id) : 9999 + a.order
          const bi = idToIndex.has(b.id) ? idToIndex.get(b.id) : 9999 + b.order
          return ai - bi
        })
        toasters.forEach((t, i) => {
          if (t) t.order = i
        })
        await persistPlacements()
        bumpRevision()
      }
      return { ok: true, revision, toasters, templates: toasters, instances: toasters }
    }

    if (op === 'duplicate' || op === 'duplicateInstance' || op === 'duplicateTemplate') {
      const src = findToaster(String(payload.id || ''))
      if (!src) return { ok: false, error: '未找到要复制的面包机' }
      const existingDirs = toasters.map((t) => t && t.outputDir).filter(Boolean)
      const copyName = `${src.name} 副本`
      const copy = sanitizeToaster(
        Object.assign({}, src, {
          id: `toaster-${crypto.randomUUID().slice(0, 8)}`,
          name: copyName,
          configDir: '',
          configPath: '',
          codeEntryPath: '',
          outputDir: allocateManagedOutputDir(dataDir, copyName, existingDirs),
          managedOutputDir: true,
          railPinned: false,
          pinned: false,
          topbarPinned: false,
          archived: false,
          watchRoutes: [],
          scheduleState: { lastRunAt: 0, lastDailyKey: '', lastSilentAt: 0 },
          lastActivityAt: 0,
          dismissedTopbarAt: 0,
          order: toasters.length,
          createdAt: ts,
          updatedAt: ts,
        }),
        { now: ts, dataDir, existingDirs },
      )
      toasters.push(copy)
      const savedCopy = await saveSingleToasterConfig(copy)
      await persistPlacements()
      bumpRevision()
      return {
        ok: true,
        revision,
        toaster: savedCopy,
        instance: savedCopy,
        template: savedCopy,
        toasters,
        templates: toasters,
        instances: toasters,
        placements,
      }
    }

    if (op === 'archive' || op === 'unarchive' || op === 'archiveTemplate' || op === 'unarchiveTemplate') {
      const targetId = String(payload.id || '')
      const idx = toasters.findIndex((item) => item && item.id === targetId)
      if (idx < 0) return { ok: false, error: '未找到指定面包机' }
      const archived = op === 'archive' || op === 'archiveTemplate'
      const candidate = sanitizeToaster(Object.assign({}, toasters[idx], { archived }), {
        fallback: toasters[idx],
        now: ts,
        dataDir,
      })
      if (!archived) {
        const nextList = toasters.slice()
        nextList[idx] = candidate
        const dagCheck = validateUnifiedPipelineDag(nextList)
        if (!dagCheck.ok) {
          return { ok: false, code: dagCheck.code, error: dagCheck.reason, cycle: dagCheck.cycle || null }
        }
      }
      toasters[idx] = candidate
      if (archived) closeWatchersForToaster(targetId)
      await persistPlacements()
      syncAllWatchers()
      bumpRevision()
      return {
        ok: true,
        revision,
        toaster: toasters[idx],
        toasters,
        templates: toasters,
        instances: toasters,
        watchers: buildWatchersSummary(),
      }
    }

    if (op === 'deploy') {
      const targetScope = String(payload.scope || 'workspace')
      if (targetScope === 'folder') {
        return bindWatchRoute(payload)
      }
      const sourceId = String(
        payload.toasterId || payload.templateId || payload.sourceInstanceId || payload.sourceId || '',
      ).trim()
      const existing = findToaster(sourceId)
      if (!existing) return { ok: false, error: '未找到指定面包机' }
      if (targetScope === 'global') {
        return updatePlacement({ op: 'pinRail', toasterId: existing.id })
      }
      if (targetScope === 'topbar') {
        return updatePlacement({ op: 'pinTopbar', toasterId: existing.id })
      }
      return updatePlacement({
        op: 'place',
        toasterId: existing.id,
        workspaceKey: payload.workspaceKey,
        workspacePath: payload.workspacePath,
      })
    }

    // Unified upsert (create or update)
    const input =
      payload.toaster && typeof payload.toaster === 'object'
        ? payload.toaster
        : payload.instance && typeof payload.instance === 'object'
          ? payload.instance
          : payload.template && typeof payload.template === 'object'
            ? payload.template
            : payload
    const existingIdx = input && input.id ? toasters.findIndex((item) => item && item.id === String(input.id)) : -1

    if (existingIdx >= 0) {
      const prev = toasters[existingIdx]
      const mergedInput = Object.assign({}, prev, input, {
        id: prev.id,
        code: input.code !== undefined ? input.code : prev.code,
        watchRoutes: input.watchRoutes !== undefined ? input.watchRoutes : prev.watchRoutes,
        scheduleState: prev.scheduleState,
        lastActivityAt: prev.lastActivityAt,
        dismissedTopbarAt: prev.dismissedTopbarAt,
        createdAt: prev.createdAt,
        updatedAt: ts,
      })
      // If caller explicitly changed outputDir without specifying managedOutputDir, re-derive managed flag.
      if (input.outputDir !== undefined && input.managedOutputDir === undefined && input.outputDir !== prev.outputDir) {
        mergedInput.managedOutputDir = canTrashManagedOutputDir(
          { managedOutputDir: true, outputDir: input.outputDir },
          dataDir,
        )
      }
      const candidate = sanitizeToaster(mergedInput, { fallback: prev, now: ts, dataDir })
      const nextToasters = toasters.slice()
      nextToasters[existingIdx] = candidate
      const dagCheck = validateUnifiedPipelineDag(nextToasters)
      if (!dagCheck.ok) {
        return { ok: false, code: dagCheck.code, error: dagCheck.reason, cycle: dagCheck.cycle || null }
      }
      toasters[existingIdx] = candidate
      const savedCard = await saveSingleToasterConfig(candidate)
      const layoutChanged =
        Boolean(savedCard.railPinned) !== Boolean(prev.railPinned) ||
        Boolean(savedCard.topbarPinned) !== Boolean(prev.topbarPinned) ||
        Boolean(savedCard.archived) !== Boolean(prev.archived)
      if (layoutChanged) {
        await persistPlacements()
      }
      syncAllWatchers()
      bumpRevision()
      if (savedCard.inputMode === 'event' && !savedCard.trigger.paused && autoStartBackground) {
        await checkEventSchedules().catch(() => {})
      }
      return {
        ok: true,
        revision,
        toaster: savedCard,
        instance: savedCard,
        template: savedCard,
        toasters,
        templates: toasters,
        instances: toasters,
        placements,
        watchers: buildWatchersSummary(),
      }
    }

    const existingDirs = toasters.map((t) => t && t.outputDir).filter(Boolean)
    const created = sanitizeToaster(
      Object.assign({}, input, {
        order: toasters.length,
        createdAt: ts,
        updatedAt: ts,
      }),
      { now: ts, dataDir, existingDirs },
    )
    const nextToasters = toasters.concat([created])
    const dagCheck = validateUnifiedPipelineDag(nextToasters)
    if (!dagCheck.ok) {
      return { ok: false, code: dagCheck.code, error: dagCheck.reason, cycle: dagCheck.cycle || null }
    }
    toasters.push(created)
    const savedCreated = await saveSingleToasterConfig(created)
    const wsKey = normalizeWorkspaceKey(payload.workspaceKey || payload.workspacePath || '')
    if (payload.placeInWorkspace === true && wsKey && !savedCreated.pinned) {
      if (!Array.isArray(placements.byWorkspace[wsKey])) placements.byWorkspace[wsKey] = []
      if (!placements.byWorkspace[wsKey].includes(savedCreated.id)) placements.byWorkspace[wsKey].push(savedCreated.id)
    }
    await persistPlacements()
    syncAllWatchers()
    bumpRevision()
    if (savedCreated.inputMode === 'event' && !savedCreated.trigger.paused && autoStartBackground) {
      await checkEventSchedules().catch(() => {})
    }
    return {
      ok: true,
      revision,
      toaster: savedCreated,
      instance: savedCreated,
      template: savedCreated,
      toasters,
      templates: toasters,
      instances: toasters,
      placements,
      watchers: buildWatchersSummary(),
    }
  }

  async function updatePlacement(payload = {}) {
    const blocked = assertEnabled()
    if (blocked) return blocked
    await ensureInit()
    const op = String(payload.op || 'railPrefs')
    const ts = now()

    if (op === 'railPrefs') {
      placements.railPrefs = sanitizeRailPrefs(Object.assign({}, placements.railPrefs, payload.railPrefs || payload))
      await persistPlacements()
      bumpRevision()
      return { ok: true, revision, placements }
    }

    if (op === 'reorder') {
      const idList = Array.isArray(payload.orderedIds) ? payload.orderedIds : payload.orderIds
      if (Array.isArray(idList)) {
        const orderMap = new Map(idList.map((id, i) => [String(id), i]))
        toasters.sort((a, b) => {
          const ai = orderMap.has(a.id) ? orderMap.get(a.id) : 9999 + a.order
          const bi = orderMap.has(b.id) ? orderMap.get(b.id) : 9999 + b.order
          return ai - bi
        })
        toasters.forEach((t, i) => {
          if (t) t.order = i
        })
        await persistPlacements()
        bumpRevision()
      }
      return { ok: true, revision, placements, toasters, instances: toasters }
    }

    const toasterId = String(payload.toasterId || '')
    const wsKey = normalizeWorkspaceKey(payload.workspaceKey || payload.workspacePath || '')
    const idx = toasters.findIndex((item) => item && item.id === toasterId)
    if (idx < 0) return { ok: false, error: '未找到指定面包机' }
    const toaster = toasters[idx]

    if (op === 'dismissEphemeralTopbar') {
      toasters[idx] = sanitizeToaster(Object.assign({}, toaster, { dismissedTopbarAt: ts }), {
        fallback: toaster,
        now: ts,
        dataDir,
      })
      await persistRuntimeState()
      bumpRevision()
      return {
        ok: true,
        revision,
        toaster: toasters[idx],
        toasters,
        instances: toasters,
        placements,
      }
    }

    if (op === 'place') {
      if (!wsKey) return { ok: false, error: '缺少目标工作区路径' }
      if (!Array.isArray(placements.byWorkspace[wsKey])) placements.byWorkspace[wsKey] = []
      if (!placements.byWorkspace[wsKey].includes(toasterId)) {
        placements.byWorkspace[wsKey].push(toasterId)
      }
      await persistPlacements()
      bumpRevision()
      return { ok: true, revision, toaster, toasters, instances: toasters, placements }
    }

    if (op === 'unplace') {
      if (wsKey) {
        if (Array.isArray(placements.byWorkspace[wsKey])) {
          placements.byWorkspace[wsKey] = placements.byWorkspace[wsKey].filter((id) => id !== toasterId)
          if (placements.byWorkspace[wsKey].length === 0) delete placements.byWorkspace[wsKey]
        }
      } else {
        for (const key of Object.keys(placements.byWorkspace || {})) {
          const next = (placements.byWorkspace[key] || []).filter((id) => id !== toasterId)
          if (next.length > 0) placements.byWorkspace[key] = next
          else delete placements.byWorkspace[key]
        }
      }
      await persistPlacements()
      bumpRevision()
      return { ok: true, revision, toaster, toasters, instances: toasters, placements }
    }

    if (op === 'pinRail' || op === 'unpinRail' || op === 'pinGlobal' || op === 'unpinGlobal') {
      const railPinned = op === 'pinRail' || op === 'pinGlobal'
      toasters[idx] = sanitizeToaster(Object.assign({}, toaster, { railPinned, pinned: railPinned }), {
        fallback: toaster,
        now: ts,
        dataDir,
      })
      if (!railPinned && op === 'unpinGlobal' && wsKey) {
        if (!Array.isArray(placements.byWorkspace[wsKey])) placements.byWorkspace[wsKey] = []
        if (!placements.byWorkspace[wsKey].includes(toasterId)) placements.byWorkspace[wsKey].push(toasterId)
      }
      await persistPlacements()
      bumpRevision()
      return {
        ok: true,
        revision,
        toaster: toasters[idx],
        instance: toasters[idx],
        toasters,
        instances: toasters,
        placements,
      }
    }

    if (op === 'pinTopbar' || op === 'unpinTopbar') {
      const topbarPinned = op === 'pinTopbar'
      toasters[idx] = sanitizeToaster(Object.assign({}, toaster, { topbarPinned }), {
        fallback: toaster,
        now: ts,
        dataDir,
      })
      await persistPlacements()
      bumpRevision()
      return {
        ok: true,
        revision,
        toaster: toasters[idx],
        instance: toasters[idx],
        toasters,
        instances: toasters,
        placements,
      }
    }

    if (op === 'stashInstance') {
      const surface =
        payload.surface === 'rail' || payload.surface === 'topbar' || payload.surface === 'folder'
          ? payload.surface
          : 'all'
      let nextPinned = Boolean(toaster.pinned)
      let nextTopbar = Boolean(toaster.topbarPinned)
      const nextRoutes = (Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []).map((r) =>
        Object.assign({}, r),
      )

      if (surface === 'rail') {
        nextPinned = false
        if (wsKey && Array.isArray(placements.byWorkspace[wsKey])) {
          placements.byWorkspace[wsKey] = placements.byWorkspace[wsKey].filter((id) => id !== toasterId)
          if (placements.byWorkspace[wsKey].length === 0) delete placements.byWorkspace[wsKey]
        } else if (!wsKey) {
          for (const key of Object.keys(placements.byWorkspace || {})) {
            const next = (placements.byWorkspace[key] || []).filter((id) => id !== toasterId)
            if (next.length > 0) placements.byWorkspace[key] = next
            else delete placements.byWorkspace[key]
          }
        }
      } else if (surface === 'topbar') {
        nextTopbar = false
      } else if (surface === 'folder') {
        const rid = String(payload.routeId || '').trim()
        const fKey = payload.folderPath ? normalizeSlashPath(payload.folderPath) : ''
        for (const r of nextRoutes) {
          if ((rid && r.id === rid) || (fKey && r.folderKey === fKey) || (!rid && !fKey)) {
            r.enabled = false
            r.hidden = true
            r.pausedReason = r.tripped ? r.pausedReason : '已收起文件夹监听'
            r.updatedAt = ts
            closeWatcherForRoute(r.id)
          }
        }
      } else {
        nextPinned = false
        nextTopbar = false
        for (const key of Object.keys(placements.byWorkspace || {})) {
          const next = (placements.byWorkspace[key] || []).filter((id) => id !== toasterId)
          if (next.length > 0) placements.byWorkspace[key] = next
          else delete placements.byWorkspace[key]
        }
        for (const r of nextRoutes) {
          r.enabled = false
          r.hidden = true
          r.pausedReason = r.tripped ? r.pausedReason : '已收起监听'
          r.updatedAt = ts
          closeWatcherForRoute(r.id)
        }
      }

      const probe = Object.assign({}, toaster, {
        pinned: nextPinned,
        topbarPinned: nextTopbar,
        watchRoutes: nextRoutes,
      })
      const stillVisibleElsewhere = hasAnyVisibleSurface(probe)
      const nextTrigger = Object.assign({}, toaster.trigger || {})
      if (
        !stillVisibleElsewhere &&
        toaster.inputMode === 'event' &&
        (nextTrigger.kind === 'daily-open' || nextTrigger.kind === 'interval' || Boolean(nextTrigger.dailyOnOpen))
      ) {
        nextTrigger.paused = true
      }

      const candidate = sanitizeToaster(
        Object.assign({}, toaster, {
          railPinned: nextPinned,
          pinned: nextPinned,
          topbarPinned: nextTopbar,
          watchRoutes: nextRoutes,
          trigger: nextTrigger,
          updatedAt: ts,
        }),
        { fallback: toaster, now: ts, dataDir },
      )
      const nextList = toasters.slice()
      nextList[idx] = candidate
      const dagCheck = validateUnifiedPipelineDag(nextList)
      if (!dagCheck.ok) {
        return { ok: false, code: dagCheck.code, error: dagCheck.reason, cycle: dagCheck.cycle || null }
      }
      toasters[idx] = candidate
      await Promise.all([saveSingleToasterConfig(toasters[idx]), persistPlacements(), persistRuntimeState()])
      syncAllWatchers()
      bumpRevision()
      return {
        ok: true,
        revision,
        surface,
        stashedAll: !stillVisibleElsewhere,
        toaster: toasters[idx],
        instance: toasters[idx],
        toasters,
        instances: toasters,
        placements,
        watchers: buildWatchersSummary(),
      }
    }

    if (op === 'unstashInstance') {
      const surface =
        payload.surface === 'rail' || payload.surface === 'topbar' || payload.surface === 'folder'
          ? payload.surface
          : 'all'
      let nextPinned = Boolean(toaster.pinned)
      let nextTopbar = Boolean(toaster.topbarPinned)
      const nextRoutes = (Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []).map((r) =>
        Object.assign({}, r),
      )

      if (surface === 'rail' || surface === 'all') {
        if (wsKey) {
          if (!Array.isArray(placements.byWorkspace[wsKey])) placements.byWorkspace[wsKey] = []
          if (!placements.byWorkspace[wsKey].includes(toasterId)) placements.byWorkspace[wsKey].push(toasterId)
        } else {
          nextPinned = true
        }
      }
      if (surface === 'topbar') nextTopbar = true
      if (surface === 'folder' || surface === 'all') {
        const rid = String(payload.routeId || '').trim()
        for (const r of nextRoutes) {
          if (!rid || r.id === rid) {
            r.hidden = false
            if (!r.tripped && payload.resumeAutomation !== false) {
              r.enabled = true
              r.pausedReason = ''
            }
            r.updatedAt = ts
          }
        }
      }
      const nextTrigger = Object.assign({}, toaster.trigger || {})
      if (payload.resumeAutomation !== false && toaster.inputMode === 'event') {
        nextTrigger.paused = false
      }
      const candidate = sanitizeToaster(
        Object.assign({}, toaster, {
          railPinned: nextPinned,
          pinned: nextPinned,
          topbarPinned: nextTopbar,
          watchRoutes: nextRoutes,
          trigger: nextTrigger,
          updatedAt: ts,
        }),
        { fallback: toaster, now: ts, dataDir },
      )
      const nextList = toasters.slice()
      nextList[idx] = candidate
      const dagCheck = validateUnifiedPipelineDag(nextList)
      if (!dagCheck.ok) {
        return { ok: false, code: dagCheck.code, error: dagCheck.reason, cycle: dagCheck.cycle || null }
      }
      toasters[idx] = candidate
      await Promise.all([saveSingleToasterConfig(toasters[idx]), persistPlacements(), persistRuntimeState()])
      syncAllWatchers()
      bumpRevision()
      return {
        ok: true,
        revision,
        surface,
        toaster: toasters[idx],
        instance: toasters[idx],
        toasters,
        instances: toasters,
        placements,
        watchers: buildWatchersSummary(),
      }
    }

    if (op === 'reorderWorkspace' && Array.isArray(payload.orderIds)) {
      const orderMap = new Map(payload.orderIds.map((id, i) => [String(id), i]))
      if (wsKey && Array.isArray(placements.byWorkspace[wsKey])) {
        placements.byWorkspace[wsKey].sort(
          (a, b) => (orderMap.has(a) ? orderMap.get(a) : 999) - (orderMap.has(b) ? orderMap.get(b) : 999),
        )
      }
      toasters.sort((a, b) => {
        const ai = orderMap.has(a.id) ? orderMap.get(a.id) : 9999 + a.order
        const bi = orderMap.has(b.id) ? orderMap.get(b.id) : 9999 + b.order
        return ai - bi
      })
      toasters.forEach((t, i) => {
        if (t) t.order = i
      })
      await persistPlacements()
      bumpRevision()
      return { ok: true, revision, placements, toasters, instances: toasters }
    }

    return { ok: false, error: `未知摆放操作：${op}` }
  }

  async function handleWatch(payload = {}) {
    const blocked = assertEnabled()
    if (blocked) return blocked
    await ensureInit()
    const op = String(payload.op || '')
    const ts = now()

    if (op === 'validate') {
      return bindWatchRoute(Object.assign({}, payload, { validateOnly: true }))
    }
    if (op === 'bind') {
      return bindWatchRoute(payload)
    }

    const found = findWatchRoute({
      routeId: payload.routeId || payload.id,
      toasterId: payload.toasterId || payload.instanceId,
      folderPath: payload.folderPath,
    })
    if (!found) {
      return { ok: false, error: '未找到指定文件夹监听路由' }
    }
    const { toaster, route, routeIndex } = found

    if (op === 'updateRoute') {
      const nextOutDir =
        payload.outputDir !== undefined
          ? String(payload.outputDir || '').trim()
          : payload.storeDir !== undefined
            ? String(payload.storeDir || '').trim()
            : route.outputDir || ''
      const nextRoute = sanitizeWatchRoute(
        Object.assign({}, route, {
          outputDir: nextOutDir,
          outputMode:
            payload.outputDir !== undefined
              ? nextOutDir
                ? 'store'
                : 'tray'
              : payload.outputMode !== undefined
                ? payload.outputMode
                : route.outputMode,
          storeDir: nextOutDir,
          mode: payload.mode !== undefined ? payload.mode : route.mode,
          enabled: payload.enabled !== undefined ? Boolean(payload.enabled) : route.enabled,
          hidden: payload.hidden !== undefined ? Boolean(payload.hidden) : route.hidden,
          updatedAt: ts,
        }),
        { now: ts },
      )
      const nextRoutes = toaster.watchRoutes.slice()
      nextRoutes[routeIndex] = nextRoute
      const candidate = sanitizeToaster(Object.assign({}, toaster, { watchRoutes: nextRoutes, updatedAt: ts }), {
        fallback: toaster,
        now: ts,
        dataDir,
      })
      const tIdx = toasters.findIndex((t) => t && t.id === toaster.id)
      const nextList = toasters.slice()
      nextList[tIdx] = candidate
      const dagCheck = validateUnifiedPipelineDag(nextList)
      if (!dagCheck.ok) {
        return { ok: false, code: dagCheck.code, error: dagCheck.reason, cycle: dagCheck.cycle || null }
      }
      toasters[tIdx] = candidate
      const savedCard = await saveSingleToasterConfig(candidate)
      syncAllWatchers()
      bumpRevision()
      return {
        ok: true,
        revision,
        route: nextRoute,
        toaster: savedCard,
        toasters,
        instances: toasters,
        watchers: buildWatchersSummary(),
      }
    }

    if (op === 'backfill') {
      const res = await scanWatchRoute(toaster, route, { backfill: true })
      bumpRevision()
      return Object.assign({ revision }, res)
    }

    if (op === 'pause') {
      route.enabled = false
      route.pausedReason = String(payload.reason || '用户手动暂停').slice(0, 160)
      route.updatedAt = ts
      toaster.updatedAt = ts
      closeWatcherForRoute(route.id)
      const savedCard = await saveSingleToasterConfig(toaster)
      await persistRuntimeState()
      const freshRoute = (savedCard && savedCard.watchRoutes.find((r) => r.id === route.id)) || route
      bumpRevision()
      return {
        ok: true,
        revision,
        route: freshRoute,
        toaster: savedCard || toaster,
        toasters,
        instances: toasters,
        watchers: buildWatchersSummary(),
      }
    }

    if (op === 'resume') {
      try {
        const st = await fsp.stat(route.folderPath)
        if (!st || !st.isDirectory()) {
          return { ok: false, code: 'WATCH_DIR_MISSING', error: '监听目录不存在或不是文件夹，无法恢复监听' }
        }
      } catch (error) {
        if (isMissingPathError(error)) {
          return { ok: false, code: 'WATCH_DIR_MISSING', error: '监听目录不存在，无法恢复监听' }
        }
      }
      const prevEnabled = route.enabled
      const prevTripped = route.tripped
      const prevHidden = route.hidden
      const prevReason = route.pausedReason
      route.enabled = true
      route.tripped = false
      route.hidden = false
      route.pausedReason = ''
      const dagCheck = validateUnifiedPipelineDag(toasters)
      if (!dagCheck.ok) {
        route.enabled = prevEnabled
        route.tripped = prevTripped
        route.hidden = prevHidden
        route.pausedReason = prevReason
        return { ok: false, code: dagCheck.code, error: dagCheck.reason, cycle: dagCheck.cycle || null }
      }
      route.updatedAt = ts
      toaster.updatedAt = ts
      await saveSingleToasterConfig(toaster)
      await persistRuntimeState()
      const fresh = findWatchRoute({ routeId: route.id, toasterId: toaster.id })
      if (fresh) startWatcherForRoute(fresh.toaster, fresh.route)
      bumpRevision()
      if (payload.scanNow === true && fresh) {
        await scanWatchRoute(fresh.toaster, fresh.route, { backfill: false }).catch(() => {})
      }
      return {
        ok: true,
        revision,
        route: (fresh && fresh.route) || route,
        toaster: (fresh && fresh.toaster) || toaster,
        toasters,
        instances: toasters,
        watchers: buildWatchersSummary(),
      }
    }

    if (op === 'unbind' || op === 'removeRoute') {
      closeWatcherForRoute(route.id)
      toaster.watchRoutes.splice(routeIndex, 1)
      toaster.updatedAt = ts
      const savedCard = await saveSingleToasterConfig(toaster)
      await persistRuntimeState()
      bumpRevision()
      return {
        ok: true,
        revision,
        removedRoute: route,
        toaster: savedCard || toaster,
        toasters,
        instances: toasters,
        watchers: buildWatchersSummary(),
      }
    }

    return { ok: false, error: `未知监听操作：${op}` }
  }

  function findLedgerMatch(toasterId, fingerprint, versionHash) {
    for (let i = ledger.entries.length - 1; i >= 0; i -= 1) {
      const entry = ledger.entries[i]
      if (
        entry &&
        entry.toasterId === toasterId &&
        entry.fingerprint === fingerprint &&
        entry.versionHash === versionHash
      ) {
        return entry
      }
    }
    return null
  }

  function recordLedgerEntry({ toasterId, fingerprint, versionHash, paths, outputs }) {
    ledger.entries.push({
      id: `led-${crypto.randomUUID().slice(0, 8)}`,
      toasterId,
      fingerprint,
      versionHash,
      paths: Array.isArray(paths) ? paths.slice(0, 32) : [],
      outputs: Array.isArray(outputs) ? outputs.map((o) => ({ name: o.name, path: o.storedPath || o.path })) : [],
      processedAt: now(),
    })
    persistLedger()
  }

  async function expandInputPathsForToaster(rawPaths, fileFilter) {
    const items = []
    const folderGroups = []
    const skippedUnsupported = []
    const seenPaths = new Set()

    async function addFile(filePath, stat, groupMeta) {
      const key = normalizeSlashPath(filePath)
      if (!key || seenPaths.has(key)) return
      seenPaths.add(key)
      const size = Number(stat.size) || 0
      if (!matchesFileFilter(filePath, size, fileFilter)) {
        skippedUnsupported.push({ path: filePath, name: path.basename(filePath) })
        return
      }
      const hash = await computeFileContentHash(filePath)
      items.push({
        path: filePath,
        name: path.basename(filePath),
        size,
        mtime: Number(stat.mtimeMs) || 0,
        hash,
        folderGroupId: groupMeta ? groupMeta.id : null,
        folderName: groupMeta ? groupMeta.folderName : null,
        folderPath: groupMeta ? groupMeta.folderPath : null,
      })
      if (groupMeta) groupMeta.count += 1
    }

    for (const rawPath of rawPaths) {
      let stat
      try {
        stat = await fsp.stat(rawPath)
      } catch {
        continue
      }
      if (stat.isDirectory()) {
        const groupMeta = {
          id: `grp-${crypto.randomUUID().slice(0, 8)}`,
          folderPath: rawPath,
          folderName: path.basename(rawPath) || rawPath,
          count: 0,
        }
        let dirents = []
        try {
          dirents = await fsp.readdir(rawPath, { withFileTypes: true })
        } catch {
          dirents = []
        }
        for (const dirent of dirents) {
          if (!dirent.isFile()) continue
          const childPath = path.join(rawPath, dirent.name)
          const childStat = await fsp.stat(childPath).catch(() => null)
          if (!childStat || !childStat.isFile()) continue
          await addFile(childPath, childStat, groupMeta)
        }
        if (groupMeta.count > 0) folderGroups.push(groupMeta)
      } else if (stat.isFile()) {
        await addFile(rawPath, stat, null)
      }
    }
    return { items, folderGroups, skippedUnsupported }
  }

  async function inspectDrop(payload = {}) {
    const blocked = assertEnabled()
    if (blocked) return blocked
    await ensureInit()
    const toaster = findToaster(String(payload.toasterId || ''))
    if (!toaster) return { ok: false, error: '未找到指定面包机' }
    if (toaster.archived) return { ok: false, error: '该面包机已归档，请先恢复后再使用' }

    const rawPaths = Array.isArray(payload.paths)
      ? payload.paths.map((p) => String(p || '').trim()).filter(Boolean)
      : []
    if (rawPaths.length === 0) return { ok: false, error: '未收到任何文件或文件夹' }

    const { items, folderGroups, skippedUnsupported } = await expandInputPathsForToaster(rawPaths, toaster.fileFilter)

    const dropLoopCheck = validateManualDropLoop({
      toaster,
      toasters,
      rawPaths,
      items,
      folderGroups,
      workspacePath: String(payload.workspacePath || '').trim(),
      fallbackDir: dataDir,
    })
    if (!dropLoopCheck.ok) {
      return { ok: false, code: dropLoopCheck.code, error: dropLoopCheck.error }
    }

    const versionHash = toaster.versionHash
    const duplicates = []
    let freshCount = 0

    if (toaster.batchMode === 'merged' && items.length > 0) {
      const setFp = computeSetFingerprint(items.map((it) => it.hash))
      const hit = findLedgerMatch(toaster.id, setFp, versionHash)
      if (hit) {
        duplicates.push({
          kind: 'set',
          fingerprint: setFp,
          name:
            folderGroups.length === 1 && folderGroups[0].count === items.length
              ? `${folderGroups[0].folderName}（共 ${items.length} 项）`
              : `合并批次（共 ${items.length} 项）`,
          paths: items.map((it) => it.path),
          processedAt: hit.processedAt,
          outputs: hit.outputs || [],
        })
      } else {
        freshCount = 1
      }
    } else {
      for (const item of items) {
        const hit = findLedgerMatch(toaster.id, item.hash, versionHash)
        if (hit) {
          item.duplicate = true
          duplicates.push({
            kind: 'file',
            fingerprint: item.hash,
            path: item.path,
            name: item.name,
            processedAt: hit.processedAt,
            outputs: hit.outputs || [],
          })
        } else {
          item.duplicate = false
          freshCount += 1
        }
      }
    }

    return {
      ok: true,
      toasterId: toaster.id,
      batchMode: toaster.batchMode,
      items,
      folderGroups,
      skippedUnsupported,
      totalFiles: items.length,
      freshCount,
      duplicateCount: duplicates.length,
      duplicates,
      needsLargeConfirm: items.length > LARGE_BATCH_CONFIRM_THRESHOLD,
    }
  }

  async function enqueue(payload = {}) {
    const blocked = assertEnabled()
    if (blocked) return blocked
    await ensureInit()
    const toaster = findToaster(String(payload.toasterId || ''))
    if (!toaster) return { ok: false, error: '未找到指定面包机' }
    if (toaster.archived) return { ok: false, error: '该面包机已归档' }

    const dedupAction = payload.dedupAction === 'reprocess' ? 'reprocess' : 'skip'
    let items = Array.isArray(payload.items) ? payload.items : null
    let folderGroups = Array.isArray(payload.folderGroups) ? payload.folderGroups : []
    if (!items && Array.isArray(payload.paths)) {
      const inspected = await inspectDrop({
        toasterId: toaster.id,
        paths: payload.paths,
        workspaceKey: payload.workspaceKey,
        workspacePath: payload.workspacePath,
      })
      if (!inspected.ok) return inspected
      items = inspected.items
      folderGroups = inspected.folderGroups
    }
    items = (Array.isArray(items) ? items : [])
      .map((it) => {
        if (!it || typeof it !== 'object') return null
        const p = typeof it.path === 'string' ? it.path.trim() : ''
        if (!p) return null
        return Object.assign({}, it, {
          path: p,
          name: typeof it.name === 'string' && it.name.trim() ? it.name.trim() : path.basename(p),
          size: Number.isFinite(Number(it.size)) ? Number(it.size) : 0,
          hash: typeof it.hash === 'string' ? it.hash : '',
        })
      })
      .filter(Boolean)
    if (items.length === 0) return { ok: false, error: '没有符合条件的可处理文件' }

    const ts = now()
    const batchId = `batch-${ts.toString(36)}-${crypto.randomUUID().slice(0, 6)}`
    const workspacePath = String(payload.workspacePath || '').trim()
    const workspaceKey = normalizeWorkspaceKey(payload.workspaceKey || workspacePath || '')
    const routeId = payload.routeId ? String(payload.routeId) : null
    const routeFolderPath = String(payload.routeFolderPath || '')
    const triggerSource = String(payload.triggerSource || 'manual')
    if (triggerSource === 'manual') {
      const dropLoopCheck = validateManualDropLoop({
        toaster,
        toasters,
        rawPaths: Array.isArray(payload.paths) ? payload.paths : [],
        items,
        folderGroups,
        workspacePath,
        fallbackDir: dataDir,
      })
      if (!dropLoopCheck.ok) {
        return { ok: false, code: dropLoopCheck.code, error: dropLoopCheck.error }
      }
    }
    const chainDepth = Math.max(0, Math.floor(Number(payload.chainDepth) || 0))
    const jobs = []

    if (toaster.batchMode === 'merged') {
      const setFp = computeSetFingerprint(items.map((it) => it.hash))
      const isDup = Boolean(findLedgerMatch(toaster.id, setFp, toaster.versionHash))
      if (isDup && dedupAction === 'skip') {
        return { ok: true, skippedAll: true, enqueuedJobs: 0, revision }
      }
      const folderName =
        folderGroups.length === 1 && folderGroups[0].count === items.length ? folderGroups[0].folderName : null
      const folderPath =
        folderGroups.length === 1 && folderGroups[0].count === items.length ? folderGroups[0].folderPath : null
      jobs.push({
        id: `job-${crypto.randomUUID().slice(0, 10)}`,
        batchId,
        toasterId: toaster.id,
        routeId,
        routeFolderPath,
        status: 'queued',
        label: folderName ? `${folderName}（${items.length} 项合并）` : `${items.length} 项合并`,
        inputs: items.map((it) => ({ path: it.path, name: it.name, size: it.size, hash: it.hash })),
        fingerprint: setFp,
        folderGroupId: folderGroups.length === 1 ? folderGroups[0].id : null,
        folderName,
        folderPath,
        triggerSource,
        chainDepth,
        silent: false,
        sessionId: null,
        pendingInput: null,
        error: null,
        outputs: [],
        createdAt: ts,
        updatedAt: ts,
      })
    } else {
      for (const item of items) {
        const isDup = Boolean(item.duplicate || findLedgerMatch(toaster.id, item.hash, toaster.versionHash))
        if (isDup && dedupAction === 'skip') continue
        jobs.push({
          id: `job-${crypto.randomUUID().slice(0, 10)}`,
          batchId,
          toasterId: toaster.id,
          routeId,
          routeFolderPath,
          status: 'queued',
          label: item.name || path.basename(item.path),
          inputs: [{ path: item.path, name: item.name, size: item.size, hash: item.hash }],
          fingerprint: item.hash,
          folderGroupId: item.folderGroupId || null,
          folderName: item.folderName || null,
          folderPath: item.folderPath || null,
          triggerSource,
          chainDepth,
          silent: false,
          sessionId: null,
          pendingInput: null,
          error: null,
          outputs: [],
          createdAt: ts,
          updatedAt: ts,
        })
      }
      if (jobs.length === 0) {
        return { ok: true, skippedAll: true, enqueuedJobs: 0, revision }
      }
    }

    const batch = {
      id: batchId,
      toasterId: toaster.id,
      toasterName: toaster.name,
      routeId,
      routeFolderPath,
      workspaceKey,
      workspacePath,
      batchMode: toaster.batchMode,
      triggerSource,
      chainDepth,
      folderGroups: folderGroups.map((g) => ({
        id: g.id,
        folderName: g.folderName,
        folderPath: g.folderPath,
      })),
      status: 'running',
      jobs,
      createdAt: ts,
      updatedAt: ts,
    }

    batches.push(batch)
    bumpRevision()
    await persistBatches()
    pumpToaster(toaster.id)
    return { ok: true, batch, enqueuedJobs: jobs.length, revision }
  }

  function pumpToaster(toasterId) {
    if (disposed) return
    let activeSet = runningByToaster.get(toasterId)
    if (!activeSet) {
      activeSet = new Set()
      runningByToaster.set(toasterId, activeSet)
    }
    if (activeSet.size >= maxPerToasterConcurrency) return

    for (const batch of batches) {
      if (!batch || batch.toasterId !== toasterId) continue
      for (const job of batch.jobs || []) {
        if (activeSet.size >= maxPerToasterConcurrency) return
        if (!job || job.status !== 'queued') continue
        launchJob(batch, job, activeSet)
      }
    }
  }

  function launchJob(batch, job, activeSet) {
    const toaster = findToaster(batch.toasterId)
    if (!toaster) {
      job.status = 'error'
      job.error = '面包机配置已不存在'
      recomputeBatchStatus(batch)
      bumpRevision()
      persistBatches()
      return
    }
    activeSet.add(job.id)
    const controller = new AbortController()
    jobControllers.set(job.id, controller)
    job.status = 'running'
    job.error = null
    job.pendingInput = null
    job.startedAt = now()
    job.updatedAt = now()
    recomputeBatchStatus(batch)
    bumpRevision()
    persistBatches()

    executeJob(toaster, batch, job, controller.signal)
      .then(async (result) => {
        if (controller.signal.aborted || job.status === 'cancelled') return
        const rawFiles = Array.isArray(result && result.outputFiles) ? result.outputFiles : []
        const replyText = String((result && result.replyText) || '').trim()
        const deliveryMode = toaster.deliveryMode || 'file'
        const isSilent =
          (deliveryMode === 'notification' || deliveryMode === 'hybrid') &&
          rawFiles.length === 0 &&
          isNoUpdateReply(replyText)

        const outputs = isSilent ? [] : await finalizeJobOutputs(toaster, batch, job, rawFiles)
        job.outputs = outputs
        job.silent = isSilent
        job.liveSnippet = ''
        job.status = 'done'
        const doneTs = now()
        job.completedAt = doneTs
        job.updatedAt = doneTs
        job.pendingInput = null
        toaster.lastActivityAt = doneTs

        if (isSilent) {
          if (toaster.scheduleState) toaster.scheduleState.lastSilentAt = doneTs
        } else {
          if (deliveryMode === 'notification' || deliveryMode === 'hybrid') {
            const summaryBody =
              replyText ||
              (outputs.length > 0
                ? `已产出 ${outputs.length} 个文件：${outputs.map((o) => o.name).join('、')}`
                : '已完成')
            pushNotificationRecord({
              toasterId: toaster.id,
              toasterName: toaster.name,
              toasterIcon: toaster.icon,
              toasterColor: toaster.color,
              jobId: job.id,
              batchId: batch.id,
              sessionId: job.sessionId || null,
              workspaceKey: batch.workspaceKey || '',
              workspacePath: batch.workspacePath || '',
              routeId: batch.routeId || job.routeId || null,
              routeFolderPath: batch.routeFolderPath || job.routeFolderPath || '',
              kind: 'summary',
              level: 'info',
              title: job.label || toaster.name,
              body: summaryBody,
              outputs,
              muted: Boolean(toaster.muted),
              toastEnabled: toaster.toastEnabled !== false,
            })
          }
          if (job.fingerprint) {
            recordLedgerEntry({
              toasterId: toaster.id,
              fingerprint: job.fingerprint,
              versionHash: toaster.versionHash,
              paths: (job.inputs || []).map((i) => i.path),
              outputs,
            })
          }
        }

        const prevBatchStatus = batch.status
        recomputeBatchStatus(batch)
        if (!isSilent && prevBatchStatus !== 'done' && batch.status === 'done') {
          if (!toaster.muted) completedSeq += 1
          const batchOutputs = []
          for (const bj of Array.isArray(batch.jobs) ? batch.jobs : []) {
            for (const out of Array.isArray(bj && bj.outputs) ? bj.outputs : []) {
              const outPath = String((out && (out.storedPath || out.path)) || '').trim()
              if (outPath) {
                batchOutputs.push({
                  id: out.id || '',
                  name: out.name || path.basename(outPath),
                  path: outPath,
                })
              }
            }
          }
          const outputDir =
            batchOutputs.length > 0
              ? path.dirname(batchOutputs[0].path)
              : resolveStorageDirectory(toaster, batch, job) || ''
          lastCompletedBatch = {
            seq: completedSeq,
            batchId: batch.id,
            toasterId: toaster.id,
            toasterName: toaster.name || '面包机',
            toasterIcon: toaster.icon || '🍞',
            deliveryMode,
            muted: Boolean(toaster.muted),
            toastEnabled: toaster.toastEnabled !== false,
            outputDir,
            outputPaths: batchOutputs.map((o) => o.path),
            outputNames: batchOutputs.map((o) => o.name),
            totalOutputs: batchOutputs.length,
            totalJobs: Array.isArray(batch.jobs) ? batch.jobs.length : 1,
            completedAt: doneTs,
          }
        }
        // Immediate session & runDir cleanup on completion (v4: no temp session tabs / promote)
        const doneSid = job.sessionId
        const doneRunDirs = [
          job.runDir,
          job.id ? store.internalRunDir(job.id, { isTestRun: false }) : '',
          job.id ? store.jobRunDir(job.id) : '',
        ].filter(Boolean)
        if (doneSid) job.lastSessionId = doneSid
        job.sessionId = null
        if (doneSid) {
          await cleanupUnreferencedSessions([doneSid], isSilent ? 'silent-no-update' : 'job-done', {
            extraDirs: doneRunDirs,
            retainRecent: true,
            keepArchived: 3,
          })
        }
        bumpRevision()
        await Promise.all([persistRuntimeState(), persistBatches()])
        onLog({
          event: isSilent ? 'toaster-job-silent' : 'toaster-job-done',
          toasterId: toaster.id,
          jobId: job.id,
          outputs: outputs.length,
        })
      })
      .catch(async (error) => {
        if (controller.signal.aborted || job.status === 'cancelled') return
        const errTs = now()
        job.status = 'error'
        job.liveSnippet = ''
        job.error = String((error && error.message) || error || '处理失败').slice(0, 300)
        job.pendingInput = null
        job.updatedAt = errTs
        toaster.lastActivityAt = errTs
        const errSid = job.sessionId
        const errRunDirs = [
          job.runDir,
          job.id ? store.internalRunDir(job.id, { isTestRun: false }) : '',
          job.id ? store.jobRunDir(job.id) : '',
        ].filter(Boolean)
        if (errSid) job.lastSessionId = errSid
        job.sessionId = null
        const deliveryMode = toaster.deliveryMode || 'file'
        if (deliveryMode === 'notification' || deliveryMode === 'hybrid') {
          pushNotificationRecord({
            toasterId: toaster.id,
            toasterName: toaster.name,
            toasterIcon: toaster.icon,
            toasterColor: toaster.color,
            jobId: job.id,
            batchId: batch.id,
            sessionId: null,
            workspaceKey: batch.workspaceKey || '',
            workspacePath: batch.workspacePath || '',
            routeId: batch.routeId || job.routeId || null,
            routeFolderPath: batch.routeFolderPath || job.routeFolderPath || '',
            kind: 'error',
            level: 'error',
            title: `执行失败：${job.label || toaster.name}`,
            body: job.error,
            outputs: [],
            muted: Boolean(toaster.muted),
            toastEnabled: true,
          })
        }
        recomputeBatchStatus(batch)
        if (errSid) {
          await cleanupUnreferencedSessions([errSid], 'job-error', {
            extraDirs: errRunDirs,
            retainRecent: true,
            keepArchived: 3,
          })
        }
        bumpRevision()
        await Promise.all([persistRuntimeState(), persistBatches()])
        onLog({
          event: 'toaster-job-error',
          toasterId: toaster.id,
          jobId: job.id,
          message: job.error,
        })
      })
      .finally(() => {
        activeSet.delete(job.id)
        jobControllers.delete(job.id)
        if (!disposed) pumpToaster(batch.toasterId)
      })
  }

  async function stageInputsForRun(job, runDir) {
    const inDir = path.join(runDir, 'in')
    await ensureDirectory(inDir)
    const staged = []
    for (const item of job.inputs || []) {
      const originalPath = item.path
      const base = sanitizeFilename(item.name || path.basename(originalPath), 'input')
      let stagedPath = originalPath
      try {
        const dest = await resolveUniquePath(inDir, base)
        const st = await fsp.stat(originalPath).catch(() => null)
        if (st && st.isFile() && st.size <= STAGE_COPY_LIMIT_BYTES) {
          await fsp
            .copyFile(originalPath, dest, fsConstants.COPYFILE_FICLONE)
            .catch(() => fsp.copyFile(originalPath, dest))
          stagedPath = dest
        } else {
          stagedPath = originalPath
        }
      } catch {
        stagedPath = originalPath
      }
      staged.push({
        originalPath,
        stagedPath,
        name: item.name || path.basename(originalPath),
        size: Number(item.size) || 0,
      })
    }
    return staged
  }

  function defaultOutputNameForJob(toaster, job) {
    const first = (job.inputs && job.inputs[0]) || { name: 'output' }
    const ext = path.extname(first.name || '')
    const stem = ext ? first.name.slice(0, -ext.length) : first.name || 'output'
    const tpl =
      toaster.batchMode === 'merged'
        ? toaster.mergedFilenameTemplate || '{{folder_or_toaster}}_{{date}}.summary.md'
        : toaster.outputFilenameTemplate || '{{stem}}.summary.md'
    return renderOutputFilename(tpl, {
      stem,
      name: first.name || 'output',
      folderName: job.folderName || '',
      toasterName: toaster.name || 'toaster',
      count: (job.inputs || []).length,
      now: now(),
    })
  }

  function extractLlmStreamDelta(chunk) {
    if (!chunk || typeof chunk !== 'object') return ''
    if (chunk.type === 'text-delta' || chunk.type === 'text' || chunk.type === 'output_text') {
      if (typeof chunk.delta === 'string') return chunk.delta
      if (typeof chunk.text === 'string') return chunk.text
      if (typeof chunk.content === 'string') return chunk.content
      if (typeof chunk.value === 'string') return chunk.value
    }
    if (chunk.type === 'content_block_delta' && chunk.delta && typeof chunk.delta === 'object') {
      if (typeof chunk.delta.text === 'string') return chunk.delta.text
    }
    if (chunk.chunk && typeof chunk.chunk === 'object') {
      return extractLlmStreamDelta(chunk.chunk)
    }
    if (chunk.event && typeof chunk.event === 'object') {
      return extractLlmStreamDelta(chunk.event)
    }
    if (typeof chunk.delta === 'string' && !chunk.type) return chunk.delta
    if (typeof chunk.text === 'string' && !chunk.type) return chunk.text
    return ''
  }

  function extractLlmStreamFinalFallback(chunk) {
    if (!chunk || typeof chunk !== 'object') return ''
    const msg =
      (chunk.message && typeof chunk.message === 'object' ? chunk.message : null) ||
      (chunk.data && chunk.data.message && typeof chunk.data.message === 'object' ? chunk.data.message : null)
    const content = msg ? msg.content : chunk.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map((b) =>
          typeof b === 'string'
            ? b
            : b && (b.type === 'text' || b.type === 'output_text') && typeof b.text === 'string'
              ? b.text
              : '',
        )
        .filter(Boolean)
        .join('\n')
    }
    return ''
  }

  function extractLlmStreamError(chunk) {
    if (!chunk || typeof chunk !== 'object') return ''
    if (chunk.type === 'error') {
      if (typeof chunk.error === 'string' && chunk.error) return chunk.error
      if (chunk.error && typeof chunk.error === 'object') {
        return String(chunk.error.message || chunk.error.code || '轻量 LLM 调用失败')
      }
      return String(chunk.message || chunk.code || '轻量 LLM 调用失败')
    }
    if (chunk.type === 'finish' && chunk.reason && typeof chunk.reason === 'object' && chunk.reason.kind === 'error') {
      return String(chunk.reason.message || chunk.reason.code || '轻量 LLM 返回异常')
    }
    if (chunk.chunk && typeof chunk.chunk === 'object') {
      return extractLlmStreamError(chunk.chunk)
    }
    return ''
  }

  async function executeLlmJob(toaster, batch, job, signal) {
    const llm = llmService()
    if (!llm || typeof llm.stream !== 'function') {
      throw new Error('轻量 LLM 服务不可用（缺少 ctx.llm.stream）')
    }
    const spec = await resolveModelForToaster(toaster, sc(), mc())
    if (!spec || !spec.model) {
      throw new Error('无法解析可用模型，请在面包机设置中手动选择模型')
    }
    const parts = []
    let remainingChars = LLM_INPUT_MAX_CHARS
    for (const item of job.inputs || []) {
      if (remainingChars <= 0) break
      let snippet = ''
      let fh = null
      try {
        fh = await fsp.open(item.path, 'r')
        const st = await fh.stat()
        if (st && st.isFile()) {
          const maxBytes = Math.max(1, Math.min(remainingChars * 4, 256 * 1024))
          const toRead = Math.min(maxBytes, Number(st.size) || 0)
          if (toRead > 0) {
            const buf = Buffer.alloc(toRead)
            const resRead = await fh.read(buf, 0, toRead, 0)
            const rawText = buf.subarray(0, resRead.bytesRead).toString('utf8')
            snippet = rawText.slice(0, remainingChars)
            remainingChars -= snippet.length
          }
        }
      } catch {
        snippet = '[非纯文本文件，轻量 LLM 模式无法直接读取二进制内容，建议切换为 Agent 会话模式]'
      } finally {
        if (fh) await fh.close().catch(() => {})
      }
      parts.push(`### 文件：${item.name}\n路径：${item.path}\n\n${snippet}`)
    }
    const deliveryMode = toaster.deliveryMode || 'file'
    const basePrompt = String(toaster.prompt || '').trim()
    const silentHint =
      deliveryMode === 'notification' || deliveryMode === 'hybrid'
        ? `\n\n仅当提示词明确要求监测变更且确实没有任何新动态时，才仅回复 ${NO_UPDATE_TOKEN} 保持静默；否则请直接输出清晰有用的 Markdown 通知正文。`
        : ''
    const userText =
      parts.length > 0
        ? `${basePrompt}${silentHint}\n\n---\n\n${parts.join('\n\n---\n\n')}`.trim()
        : `${basePrompt}${silentHint}`.trim()
    const request = {
      provider: spec.provider || undefined,
      model: spec.model,
      maxTokens: 4096,
      purpose: 'toaster-llm',
      messages: [
        {
          role: 'system',
          content: [
            {
              type: 'text',
              text: '你是一个精准高效的文件处理与提醒面包机助手。请直接输出结构清晰的 Markdown 最终内容，不要多余寒暄。',
            },
          ],
        },
        { role: 'user', content: [{ type: 'text', text: userText }] },
      ],
    }
    if (spec.reasoningEffort) request.reasoningEffort = spec.reasoningEffort

    const llmAbort = new AbortController()
    let timedOut = false
    const onParentAbort = () => llmAbort.abort()
    if (signal) {
      if (signal.aborted) llmAbort.abort()
      else signal.addEventListener('abort', onParentAbort, { once: true })
    }
    const timer = setTimeout(
      () => {
        timedOut = true
        llmAbort.abort()
      },
      Math.min(jobTimeoutMs, 120000),
    )
    if (typeof timer.unref === 'function') timer.unref()

    let outputText = ''
    let fallbackText = ''
    let seenChunkCount = 0
    let lastSnippetBump = 0
    try {
      const iterable = await llm.stream(request, llmAbort.signal)
      if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') {
        throw new Error('轻量 LLM 流接口返回无效迭代器')
      }
      for await (const chunk of iterable) {
        if (llmAbort.signal.aborted) break
        seenChunkCount += 1
        const errMsg = extractLlmStreamError(chunk)
        if (errMsg) {
          throw new Error(errMsg)
        }
        const delta = extractLlmStreamDelta(chunk)
        if (delta) {
          outputText += delta
          job.liveSnippet = outputText.slice(-240)
          if (activeTestRun && activeTestRun.jobId === job.id) {
            activeTestRun.liveSnippet = job.liveSnippet
          }
          const tNow = now()
          if (tNow - lastSnippetBump >= 250) {
            lastSnippetBump = tNow
            bumpRevision()
          }
        } else if (!outputText) {
          const fb = extractLlmStreamFinalFallback(chunk)
          if (fb) fallbackText = fb
        }
      }
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onParentAbort)
    }

    if (signal && signal.aborted) throw new Error('任务已取消')
    if (timedOut) throw new Error('轻量 LLM 请求超时')
    const trimmedReply = (outputText || fallbackText).trim()
    if (!trimmedReply) {
      onLog({
        event: 'toaster-llm-empty-output',
        toasterId: toaster.id,
        jobId: job.id,
        model: spec.model,
        provider: spec.provider || '',
        seenChunkCount,
      })
      throw new Error('轻量 LLM 返回内容为空')
    }
    if (deliveryMode === 'notification' || (deliveryMode === 'hybrid' && isNoUpdateReply(trimmedReply))) {
      return { outputFiles: [], replyText: trimmedReply }
    }
    const outDir = job.customOutDir || store.stagingOutDir(batch.id, job.id)
    await ensureDirectory(outDir)
    const fileName = defaultOutputNameForJob(toaster, job)
    const outPath = await resolveUniquePath(outDir, fileName)
    await fsp.writeFile(outPath, trimmedReply + '\n', 'utf8')
    const files = await walkFilesRecursive(outDir)
    return { outputFiles: files, replyText: trimmedReply }
  }

  async function executeAgentJob(toaster, batch, job, signal) {
    const controller = sc()
    if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      throw new Error('DSH 会话服务不可用（缺少 sessionController）')
    }

    const isTestRun = Boolean(batch && batch.isTestRun)
    const outDir = job.customOutDir || store.stagingOutDir(batch.id, job.id)
    const runDir = store.internalRunDir(job.id, { isTestRun })
    const runOutDir = path.join(runDir, 'out')
    await Promise.all([ensureDirectory(outDir), ensureDirectory(runOutDir)])
    job.runDir = runDir

    const stagedInputs = await stageInputsForRun(job, runDir)
    const useSourceWs = Boolean(toaster.useSourceWorkspaceCwd && batch.workspacePath && !isTestRun)
    const cwd = useSourceWs ? batch.workspacePath : runDir

    let internalKind = ''
    let internalWorkspaceId = undefined
    if (!useSourceWs) {
      internalKind = isTestRun ? 'temp' : 'toaster'
      if (internalWorkspaces && typeof internalWorkspaces.ensureWorkspace === 'function') {
        const ws = await internalWorkspaces.ensureWorkspace(internalKind)
        if (ws && ws.workspaceId) internalWorkspaceId = ws.workspaceId
      }
    }

    // DSH session.create strictly accepts workspaceId OR cwd, never both.
    const createReq = internalWorkspaceId ? { workspaceId: internalWorkspaceId } : { cwd }
    const created = await controller.create(createReq, makeTimeoutSignal(15000))
    const sessionId = created && created.sessionId ? String(created.sessionId) : ''
    if (!sessionId) throw new Error('创建面包机隔离会话失败')
    if (internalKind && internalWorkspaces && typeof internalWorkspaces.attachSessionTo === 'function') {
      await internalWorkspaces.attachSessionTo(internalKind, sessionId).catch(() => {})
    }
    job.sessionId = sessionId
    job.updatedAt = now()
    if (isTestRun && activeTestRun && activeTestRun.jobId === job.id) {
      activeTestRun.sessionId = sessionId
      activeTestRun.runDir = runDir
    }
    bumpRevision()
    if (!isTestRun) persistBatches()

    try {
      const spec = await resolveModelForToaster(toaster, controller, mc())
      if (spec && spec.provider && spec.model) {
        await selectSessionLocalModel({
          sessionId,
          provider: spec.provider,
          model: spec.model,
          reasoningEffort: spec.reasoningEffort || '',
          agents: () => resolveDep(deps.agents),
          sessionController: controller,
          llm: llmService,
          signal: makeTimeoutSignal(10000),
        })
      }
    } catch (error) {
      onLog({
        event: 'toaster-select-model-warn',
        jobId: job.id,
        message: String((error && error.message) || error).slice(0, 120),
      })
    }

    if (toaster.permission) {
      try {
        const presets = resolveDep(deps.permissionPresets)
        const sessions = resolveDep(deps.sessions)
        if (presets && sessions && typeof presets.set === 'function') {
          const live = typeof sessions.get === 'function' ? sessions.get(sessionId) : null
          if (live) presets.set(live, toaster.permission)
        }
      } catch (error) {
        onLog({
          event: 'toaster-permission-warn',
          jobId: job.id,
          message: String((error && error.message) || error).slice(0, 120),
        })
      }
    }

    if (signal.aborted || (isTestRun && (!activeTestRun || activeTestRun.jobId !== job.id))) {
      cancelSessionSafe(controller, sessionId)
      if (isTestRun) {
        await disposeDisposableSession(sessionId, {
          reason: 'test-run-aborted',
          runDirs: [runDir, store.jobRunDir(job.id)].filter(Boolean),
          clearFromBatches: false,
        }).catch(() => {})
      }
      throw new Error('任务已取消')
    }

    const agentOutputDir = toaster.useSourceWorkspaceCwd && batch.workspacePath && !isTestRun ? outDir : runOutDir
    const defaultFileName = defaultOutputNameForJob(toaster, job)
    const promptText = buildAgentPrompt(toaster, {
      inputs: stagedInputs,
      outputDir: agentOutputDir,
      workspacePath: batch.workspacePath || '',
      folderName: job.folderName || '',
      defaultOutputFilename: defaultFileName,
    })

    const combineWithTimeout = (ms) => {
      const timeoutSig = makeTimeoutSignal(ms)
      if (signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
        return { signal: AbortSignal.any([signal, timeoutSig]), cleanup: () => {} }
      }
      const ac = new AbortController()
      const onParent = () => ac.abort()
      const onTimeout = () => ac.abort()
      if (signal) {
        if (signal.aborted) ac.abort()
        else signal.addEventListener('abort', onParent, { once: true })
      }
      if (timeoutSig) {
        if (timeoutSig.aborted) ac.abort()
        else timeoutSig.addEventListener('abort', onTimeout, { once: true })
      }
      return {
        signal: ac.signal,
        cleanup: () => {
          if (signal) signal.removeEventListener('abort', onParent)
          if (timeoutSig) timeoutSig.removeEventListener('abort', onTimeout)
        },
      }
    }

    const requestId = `toaster-${job.id}-${crypto.randomUUID().slice(0, 6)}`
    const promptCallSig = combineWithTimeout(20000)
    try {
      await controller.prompt(
        {
          sessionId,
          requestId,
          mode: 'queue',
          content: [{ type: 'text', text: promptText }],
        },
        promptCallSig.signal,
      )
    } finally {
      promptCallSig.cleanup()
    }
    if (signal && signal.aborted) {
      cancelSessionSafe(controller, sessionId)
      throw new Error('任务已取消')
    }

    const startedAt = now()
    let sawRunning = false
    let idleTicks = 0
    let consecutiveStateErrors = 0
    while (true) {
      if (signal.aborted) {
        cancelSessionSafe(controller, sessionId)
        throw new Error('任务已取消')
      }
      if (now() - startedAt > jobTimeoutMs) {
        cancelSessionSafe(controller, sessionId)
        throw new Error('任务执行超时')
      }

      let state = null
      if (typeof controller.state === 'function') {
        const stateSig = combineWithTimeout(10000)
        try {
          state = await controller.state({ sessionId }, stateSig.signal)
          consecutiveStateErrors = 0
        } catch (err) {
          if (signal.aborted) {
            cancelSessionSafe(controller, sessionId)
            throw new Error('任务已取消')
          }
          consecutiveStateErrors += 1
          state = null
          if (consecutiveStateErrors >= 5) {
            throw err instanceof Error ? err : new Error('查询会话状态失败')
          }
        } finally {
          stateSig.cleanup()
        }
      }

      const pendingInput = normalizePendingInput(state && state.pendingInput)
      const running = Boolean(state && (state.running === true || state.busy === true))

      if (pendingInput) {
        sawRunning = true
        idleTicks = 0
        if (job.status !== 'pending') {
          job.status = 'pending'
          job.pendingInput = pendingInput
          job.updatedAt = now()
          if (isTestRun && activeTestRun && activeTestRun.jobId === job.id) {
            activeTestRun.status = 'pending'
            activeTestRun.pendingInput = pendingInput
          } else {
            recomputeBatchStatus(batch)
            persistBatches()
          }
          bumpRevision()
        }
      } else if (running) {
        sawRunning = true
        idleTicks = 0
        if (job.status !== 'running') {
          job.status = 'running'
          job.pendingInput = null
          job.updatedAt = now()
          if (isTestRun && activeTestRun && activeTestRun.jobId === job.id) {
            activeTestRun.status = 'running'
            activeTestRun.pendingInput = null
          } else {
            recomputeBatchStatus(batch)
            persistBatches()
          }
          bumpRevision()
        }
      } else {
        idleTicks += 1
        if (sawRunning || idleTicks >= 2) {
          let hasReply = false
          if (typeof controller.events === 'function') {
            try {
              const page = await controller.events(
                { address: { kind: 'session', sessionId }, maxMessages: 30 },
                makeTimeoutSignal(12000),
              )
              const extracted = extractFinalAssistantReply(page)
              if (extracted && extracted.text) hasReply = true
            } catch {
              /* fall through */
            }
          }
          const dirFiles = (await walkFilesRecursive(runOutDir)).concat(await walkFilesRecursive(outDir))
          if (sawRunning || hasReply || dirFiles.length > 0 || idleTicks >= 5) {
            break
          }
        }
      }
      await sleep(pollMs, signal)
    }

    const deliveryMode = toaster.deliveryMode || 'file'
    let outputFiles = []
    if (deliveryMode !== 'notification') {
      const runOutFiles = await walkFilesRecursive(runOutDir)
      for (const file of runOutFiles) {
        const dest = await resolveUniquePath(outDir, file.name)
        await copyTree(file.path, dest, { mode: 'move' })
      }
      outputFiles = await walkFilesRecursive(outDir)

      if (outputFiles.length === 0 && !(toaster.useSourceWorkspaceCwd && batch.workspacePath && !isTestRun)) {
        let topEntries = []
        try {
          topEntries = await fsp.readdir(runDir, { withFileTypes: true })
        } catch {
          topEntries = []
        }
        for (const dirent of topEntries) {
          if (!dirent.isFile() || dirent.name.startsWith('.')) continue
          const srcPath = path.join(runDir, dirent.name)
          const dest = await resolveUniquePath(outDir, dirent.name)
          await copyTree(srcPath, dest, { mode: 'move' })
        }
        outputFiles = await walkFilesRecursive(outDir)
      }
    }

    let replyText = ''
    if (
      typeof controller.events === 'function' &&
      (outputFiles.length === 0 || deliveryMode === 'notification' || deliveryMode === 'hybrid')
    ) {
      try {
        const page = await controller.events(
          { address: { kind: 'session', sessionId }, maxMessages: 60 },
          makeTimeoutSignal(15000),
        )
        const extracted = extractFinalAssistantReply(page)
        replyText = String((extracted && extracted.text) || '').trim()
      } catch {
        replyText = ''
      }
    }

    if (deliveryMode === 'notification') {
      if (!replyText) throw new Error('会话已结束但未检测到通知摘要正文')
      return { outputFiles: [], replyText }
    }

    if (deliveryMode === 'hybrid' && outputFiles.length === 0 && isNoUpdateReply(replyText)) {
      return { outputFiles: [], replyText }
    }

    if (outputFiles.length === 0) {
      if (!replyText) {
        throw new Error('会话已结束但未检测到输出文件或助手正文')
      }
      const dest = await resolveUniquePath(outDir, defaultFileName)
      await fsp.writeFile(dest, replyText + '\n', 'utf8')
      outputFiles = await walkFilesRecursive(outDir)
      onLog({
        event: 'toaster-reply-fallback',
        toasterId: toaster.id,
        jobId: job.id,
        bytes: Buffer.byteLength(replyText, 'utf8'),
      })
    }

    return { outputFiles, replyText }
  }

  async function executeJob(toaster, batch, job, signal) {
    const codeCfg = toaster && toaster.code && typeof toaster.code === 'object' ? toaster.code : {}
    const codeMode = codeCfg.mode || 'none'
    const buildCodeContext = (phase, extra = {}) => ({
      phase,
      toaster,
      batch,
      job,
      code: {
        mode: codeMode,
        runtime: codeCfg.runtime || 'node',
        entry: codeCfg.entry || '',
        entryPath: toaster.codeEntryPath || '',
        script: codeCfg.script || '',
      },
      inputs: Array.isArray(job && job.inputs) ? job.inputs : [],
      outputDir: (job && job.customOutDir) || resolveStorageDirectory(toaster, batch, job),
      isTestRun: Boolean(batch && batch.isTestRun),
      ...extra,
    })

    if (toaster.engine === 'code' || codeMode === 'script-only') {
      if (!codeRunner) {
        throw new Error('本地代码引擎将在卡片开发阶段启用，请先切换为 Agent 会话或轻量 LLM 模式')
      }
      const customRes = await codeRunner(buildCodeContext('script-only'), signal)
      return {
        outputFiles: Array.isArray(customRes && customRes.outputFiles) ? customRes.outputFiles : [],
        replyText: String((customRes && customRes.replyText) || ''),
      }
    }

    let effectiveToaster = toaster
    let effectiveJob = job
    if (codeMode === 'pre-script' && codeRunner) {
      const preRes = await codeRunner(buildCodeContext('pre-script'), signal)
      if (preRes && preRes.shortCircuit === true) {
        return {
          outputFiles: Array.isArray(preRes.outputFiles) ? preRes.outputFiles : [],
          replyText: String(preRes.replyText || ''),
        }
      }
      if (preRes && typeof preRes.promptOverride === 'string') {
        effectiveToaster = Object.assign({}, effectiveToaster, { prompt: preRes.promptOverride })
      }
      if (preRes && Array.isArray(preRes.inputsOverride)) {
        const normalizedOverride = preRes.inputsOverride
          .map((item) => {
            if (typeof item === 'string' && item.trim()) {
              const p = item.trim()
              return { path: p, name: path.basename(p), size: 0, hash: '' }
            }
            if (item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim()) {
              const p = item.path.trim()
              return Object.assign({}, item, {
                path: p,
                name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : path.basename(p),
                size: Number.isFinite(Number(item.size)) ? Number(item.size) : 0,
                hash: typeof item.hash === 'string' ? item.hash : '',
              })
            }
            return null
          })
          .filter(Boolean)
        effectiveJob = Object.assign({}, effectiveJob, { inputs: normalizedOverride })
      }
    }

    const baseResult =
      effectiveToaster.engine === 'llm'
        ? await executeLlmJob(effectiveToaster, batch, effectiveJob, signal)
        : await executeAgentJob(effectiveToaster, batch, effectiveJob, signal)

    if (codeMode === 'post-script' && codeRunner) {
      const postRes = await codeRunner(buildCodeContext('post-script', { result: baseResult }), signal)
      if (postRes && typeof postRes === 'object') {
        return {
          outputFiles: Array.isArray(postRes.outputFiles) ? postRes.outputFiles : baseResult.outputFiles,
          replyText: postRes.replyText !== undefined ? String(postRes.replyText) : baseResult.replyText,
        }
      }
    }
    return baseResult
  }

  function resolveStorageDirectory(toaster, batch, job) {
    const rid = (batch && batch.routeId) || (job && job.routeId) || ''
    const foundRoute = rid ? findWatchRoute({ routeId: rid, toasterId: toaster.id }) : null
    const route = foundRoute ? foundRoute.route : null
    const firstInputDir =
      job && Array.isArray(job.inputs) && job.inputs[0] && job.inputs[0].path ? path.dirname(job.inputs[0].path) : ''
    const watchFolderPath = (route && route.folderPath) || (batch && batch.routeFolderPath) || ''
    const workspacePath = (route && route.workspacePath) || (batch && batch.workspacePath) || ''
    const effRaw =
      effectiveRouteOutputDir(toaster, route) ||
      allocateManagedOutputDir(dataDir, toaster.name, []) ||
      `Toaster/${sanitizeFilename(toaster.name, 'output')}`
    const rootDir = resolveToasterPath(effRaw, {
      sourceDir: firstInputDir || watchFolderPath || workspacePath,
      watchFolderPath,
      workspacePath,
      fallbackDir: dataDir,
    })
    return job && job.folderName ? path.join(rootDir, sanitizeFilename(job.folderName, 'folder')) : rootDir
  }

  async function finalizeJobOutputs(toaster, batch, job, outputFiles) {
    const ts = now()
    const results = []
    const nextChainDepth = (Number(job.chainDepth) || 0) + 1
    const rid = (batch && batch.routeId) || (job && job.routeId) || ''
    const foundRoute = rid ? findWatchRoute({ routeId: rid, toasterId: toaster.id }) : null
    const route = foundRoute ? foundRoute.route : null
    const hasCustomRouteOut = Boolean(route && route.outputDir)
    const destDir = resolveStorageDirectory(toaster, batch, job)
    await ensureDirectory(destDir)
    const sourceFolder =
      (route && route.folderPath ? path.basename(route.folderPath) : '') ||
      (job && job.folderName) ||
      (job && job.inputs && job.inputs[0] && job.inputs[0].path
        ? path.basename(path.dirname(job.inputs[0].path))
        : '') ||
      (batch && batch.workspacePath ? path.basename(batch.workspacePath) : '')

    for (const file of outputFiles) {
      const targetPath = await resolveUniquePath(destDir, file.name)
      recordAutoOutput(targetPath, nextChainDepth, toaster.id, route ? route.id : '')
      await copyTree(file.path, targetPath, { mode: 'move' })
      invalidateFiles([destDir, targetPath])

      results.push({
        id: `out-${crypto.randomUUID().slice(0, 10)}`,
        jobId: job.id,
        batchId: batch.id,
        toasterId: toaster.id,
        workspaceKey: (batch && batch.workspaceKey) || '',
        workspacePath: (batch && batch.workspacePath) || '',
        routeId: rid || null,
        routeFolderPath: (route && route.folderPath) || (batch && batch.routeFolderPath) || '',
        sourceFolder,
        customRouteDir: hasCustomRouteOut ? destDir : '',
        name: path.basename(targetPath),
        path: targetPath,
        storedPath: targetPath,
        size: file.size || 0,
        folderGroupId: job.folderGroupId || null,
        folderName: job.folderName || null,
        sessionId: job.sessionId || null,
        status: 'stored',
        createdAt: ts,
      })
    }
    return results
  }

  async function startTestRun(payload = {}) {
    await cleanupTestRun()
    const ts = now()
    const rawDraft =
      (payload.draftToaster && typeof payload.draftToaster === 'object' && payload.draftToaster) ||
      (payload.toaster && typeof payload.toaster === 'object' && payload.toaster) ||
      {}
    const sourceToaster = rawDraft && rawDraft.id ? findToaster(String(rawDraft.id)) : null
    const draftToaster = sanitizeToaster(
      Object.assign({}, rawDraft, {
        id: `test-toaster-${crypto.randomUUID().slice(0, 6)}`,
      }),
      {
        now: ts,
        dataDir,
        configDir: sourceToaster ? sourceToaster.configDir : '',
        configPath: sourceToaster ? sourceToaster.configPath : '',
      },
    )
    const workspacePath = String(payload.workspacePath || '').trim()
    const workspaceKey = normalizeWorkspaceKey(payload.workspaceKey || workspacePath || '')
    const rawPaths = Array.isArray(payload.paths)
      ? payload.paths.map((p) => String(p || '').trim()).filter(Boolean)
      : []

    let inputs = []
    let folderName = null
    let folderPath = null
    if (draftToaster.inputMode !== 'event') {
      if (rawPaths.length === 0) {
        return { ok: false, error: '请先拖入一个测试文件或文件夹到试运行卡片' }
      }
      const expanded = await expandInputPathsForToaster(rawPaths, draftToaster.fileFilter)
      if (expanded.items.length === 0) {
        return { ok: false, error: '拖入的文件不符合当前面包机的文件类型或大小过滤规则' }
      }
      const selectedItems = draftToaster.batchMode === 'merged' ? expanded.items : expanded.items.slice(0, 1)
      inputs = selectedItems.map((it) => ({ path: it.path, name: it.name, size: it.size, hash: it.hash }))
      if (expanded.folderGroups.length === 1) {
        folderName = expanded.folderGroups[0].folderName
        folderPath = expanded.folderGroups[0].folderPath
      }
    }

    const runId = `test-${ts.toString(36)}-${crypto.randomUUID().slice(0, 6)}`
    const jobId = `testjob-${crypto.randomUUID().slice(0, 8)}`
    const outDir = store.testRunOutDir(runId)
    const label =
      inputs.length > 0
        ? inputs.length === 1
          ? inputs[0].name
          : `${inputs[0].name} 等 ${inputs.length} 项`
        : `${draftToaster.name} · 试运行`

    const testJob = {
      id: jobId,
      batchId: runId,
      toasterId: draftToaster.id,
      customOutDir: outDir,
      status: 'running',
      label,
      inputs,
      fingerprint: '',
      folderGroupId: null,
      folderName,
      folderPath,
      triggerSource: 'test-run',
      chainDepth: 0,
      silent: false,
      sessionId: null,
      pendingInput: null,
      error: null,
      outputs: [],
      createdAt: ts,
      updatedAt: ts,
    }
    const testBatch = {
      id: runId,
      isTestRun: true,
      toasterId: draftToaster.id,
      toasterName: draftToaster.name,
      workspaceKey,
      workspacePath,
      batchMode: draftToaster.batchMode,
      triggerSource: 'test-run',
      folderGroups: [],
      status: 'running',
      jobs: [testJob],
      createdAt: ts,
      updatedAt: ts,
    }

    const runState = {
      runId,
      jobId,
      status: 'running',
      label,
      toasterName: draftToaster.name,
      toasterIcon: draftToaster.icon,
      toasterColor: draftToaster.color,
      deliveryMode: draftToaster.deliveryMode,
      outputMode: draftToaster.outputMode,
      sessionId: null,
      pendingInput: null,
      outputs: [],
      notification: null,
      silent: false,
      error: null,
      startedAt: ts,
      completedAt: 0,
    }
    activeTestRun = runState
    const ac = new AbortController()
    testRunAbortController = ac
    bumpRevision()

    executeJob(draftToaster, testBatch, testJob, ac.signal)
      .then((result) => {
        if (ac.signal.aborted || activeTestRun !== runState) return
        const rawFiles = Array.isArray(result && result.outputFiles) ? result.outputFiles : []
        const replyText = String((result && result.replyText) || '').trim()
        const deliveryMode = draftToaster.deliveryMode || 'file'
        const isSilent =
          (deliveryMode === 'notification' || deliveryMode === 'hybrid') &&
          rawFiles.length === 0 &&
          isNoUpdateReply(replyText)

        const simulatedDir =
          deliveryMode !== 'notification' ? resolveStorageDirectory(draftToaster, testBatch, testJob) : ''

        runState.outputs = isSilent
          ? []
          : rawFiles.map((file) => ({
              id: `testout-${crypto.randomUUID().slice(0, 8)}`,
              name: path.basename(file.path),
              path: file.path,
              size: file.size || 0,
              simulatedStorePath: simulatedDir ? path.join(simulatedDir, path.basename(file.path)) : '',
              status: 'landed',
              isTestOutput: true,
              createdAt: now(),
            }))
        runState.silent = isSilent
        if (!isSilent && (deliveryMode === 'notification' || deliveryMode === 'hybrid')) {
          runState.notification = {
            id: `testnotif-${crypto.randomUUID().slice(0, 8)}`,
            toasterName: draftToaster.name,
            toasterIcon: draftToaster.icon,
            toasterColor: draftToaster.color,
            level: 'info',
            title: label,
            body:
              replyText ||
              (runState.outputs.length > 0
                ? `已试运行产出 ${runState.outputs.length} 个文件：${runState.outputs.map((o) => o.name).join('、')}`
                : '试运行已完成'),
            createdAt: now(),
          }
        }
        runState.status = 'done'
        runState.pendingInput = null
        runState.completedAt = now()
        bumpRevision()
      })
      .catch(async (error) => {
        if (ac.signal.aborted || activeTestRun !== runState) {
          if (testJob.sessionId || testJob.runDir) {
            await disposeDisposableSession(testJob.sessionId, {
              reason: 'test-run-aborted',
              runDirs: [
                store.testRunDir(runId),
                testJob.runDir,
                store.internalRunDir(jobId, { isTestRun: true }),
                store.jobRunDir(jobId),
              ].filter(Boolean),
              clearFromBatches: false,
            }).catch(() => {})
          }
          return
        }
        runState.status = 'error'
        runState.error = String((error && error.message) || error || '试运行失败').slice(0, 300)
        runState.pendingInput = null
        runState.completedAt = now()
        if (draftToaster.deliveryMode === 'notification' || draftToaster.deliveryMode === 'hybrid') {
          runState.notification = {
            id: `testnotif-${crypto.randomUUID().slice(0, 8)}`,
            toasterName: draftToaster.name,
            toasterIcon: draftToaster.icon,
            toasterColor: draftToaster.color,
            level: 'error',
            title: `试运行失败：${label}`,
            body: runState.error,
            createdAt: now(),
          }
        }
        bumpRevision()
      })

    return { ok: true, testRun: publicTestRunSnapshot(), revision }
  }

  async function control(payload = {}) {
    const blocked = assertEnabled()
    if (blocked) return blocked
    await ensureInit()
    const op = String(payload.op || '')
    const ts = now()

    if (op === 'testRunStart') {
      return startTestRun(payload)
    }

    if (op === 'testRunCleanup') {
      await cleanupTestRun()
      return { ok: true, cleaned: true, revision }
    }

    if (op === 'cleanupDisposableSessions') {
      return cleanupAllDisposableSessions({ includeLegacy: payload.includeLegacy !== false })
    }

    if (op === 'stopToaster') {
      const toasterId = String(payload.toasterId || '')
      let stopped = 0
      const cancelledSids = []
      const controller = sc()
      for (const batch of batches) {
        if (!batch || batch.toasterId !== toasterId) continue
        for (const job of batch.jobs || []) {
          if (job.status === 'running' || job.status === 'queued' || job.status === 'pending') {
            job.status = 'cancelled'
            job.pendingInput = null
            job.liveSnippet = ''
            job.updatedAt = ts
            stopped += 1
            const ac = jobControllers.get(job.id)
            if (ac) ac.abort()
            cancelSessionSafe(controller, job.sessionId)
            if (job.sessionId) cancelledSids.push(job.sessionId)
          }
        }
        recomputeBatchStatus(batch)
      }
      bumpRevision()
      await persistBatches()
      if (cancelledSids.length > 0) {
        await cleanupUnreferencedSessions(cancelledSids, 'stop-toaster')
      }
      return { ok: true, stopped, revision }
    }

    if (op === 'cancelJob') {
      const found = findJob(String(payload.jobId || ''))
      if (!found) return { ok: false, error: '未找到指定任务' }
      const { batch, job } = found
      if (job.status === 'running' || job.status === 'queued' || job.status === 'pending') {
        job.status = 'cancelled'
        job.pendingInput = null
        job.liveSnippet = ''
        job.updatedAt = ts
        const ac = jobControllers.get(job.id)
        if (ac) ac.abort()
        const sid = job.sessionId
        cancelSessionSafe(sc(), sid)
        recomputeBatchStatus(batch)
        bumpRevision()
        await persistBatches()
        if (sid) await cleanupUnreferencedSessions([sid], 'cancel-job')
      }
      return { ok: true, revision }
    }

    if (op === 'dismissJob') {
      const jobId = String(payload.jobId || '')
      const toasterId = String(payload.toasterId || '')
      const found = findJob(jobId)
      if (!found) return { ok: false, error: '未找到指定任务' }
      const { batch, job } = found
      if (toasterId && batch.toasterId !== toasterId) return { ok: false, error: '任务不属于指定面包机' }
      if (job.status === 'running' || job.status === 'queued' || job.status === 'pending') {
        return { ok: false, error: '进行中的任务无法忽略，请先停止或取消' }
      }
      const sid = job.sessionId
      batch.jobs = (batch.jobs || []).filter((j) => j && j.id !== jobId)
      if (batch.jobs.length === 0) {
        batches = batches.filter((b) => b && b.id !== batch.id)
      } else {
        recomputeBatchStatus(batch)
      }
      bumpRevision()
      await persistBatches()
      if (sid) await cleanupUnreferencedSessions([sid], 'dismiss-job')
      return { ok: true, revision }
    }

    if (op === 'clearErrors') {
      const toasterId = String(payload.toasterId || '')
      let cleared = 0
      const removedSids = []
      for (const batch of batches) {
        if (!batch) continue
        if (toasterId && batch.toasterId !== toasterId) continue
        const kept = []
        for (const j of batch.jobs || []) {
          if (j && j.status === 'error') {
            cleared += 1
            if (j.sessionId) removedSids.push(j.sessionId)
          } else {
            kept.push(j)
          }
        }
        batch.jobs = kept
        recomputeBatchStatus(batch)
      }
      batches = batches.filter((b) => b && Array.isArray(b.jobs) && b.jobs.length > 0)
      if (cleared > 0) {
        bumpRevision()
        await persistBatches()
        if (removedSids.length > 0) {
          await cleanupUnreferencedSessions(removedSids, 'clear-errors')
        }
      }
      return { ok: true, cleared, revision }
    }

    if (op === 'retryJob') {
      const found = findJob(String(payload.jobId || ''))
      if (!found) return { ok: false, error: '未找到指定任务' }
      const { batch, job } = found
      if (job.status === 'error' || job.status === 'cancelled' || job.status === 'interrupted') {
        job.status = 'queued'
        job.error = null
        job.pendingInput = null
        job.updatedAt = ts
        recomputeBatchStatus(batch)
        bumpRevision()
        await persistBatches()
        pumpToaster(batch.toasterId)
      }
      return { ok: true, revision }
    }

    if (op === 'resumeInterrupted') {
      const toasterId = String(payload.toasterId || '')
      let resumed = 0
      const touched = new Set()
      for (const batch of batches) {
        if (!batch || (toasterId && batch.toasterId !== toasterId)) continue
        for (const job of batch.jobs || []) {
          if (job.status === 'interrupted') {
            job.status = 'queued'
            job.error = null
            job.updatedAt = ts
            resumed += 1
            touched.add(batch.toasterId)
          }
        }
        recomputeBatchStatus(batch)
      }
      bumpRevision()
      await persistBatches()
      for (const tid of touched) pumpToaster(tid)
      return { ok: true, resumed, revision }
    }

    if (op === 'reloadConfigs') {
      return reloadConfigs()
    }

    if (op === 'runEvent') {
      const toasterId = String(payload.toasterId || '')
      const toaster = findToaster(toasterId)
      if (!toaster) return { ok: false, error: '未找到指定面包机' }
      return enqueueEventJob(toaster, {
        triggerSource: 'manual',
        workspacePath: payload.workspacePath || '',
        workspaceKey: payload.workspaceKey || '',
      })
    }

    if (op === 'pauseSchedule' || op === 'resumeSchedule') {
      const toasterId = String(payload.toasterId || '')
      const idx = toasters.findIndex((item) => item && item.id === toasterId)
      if (idx < 0) return { ok: false, error: '未找到指定面包机' }
      const toaster = toasters[idx]
      const paused = op === 'pauseSchedule'
      const nextTrigger = Object.assign({}, toaster.trigger || {}, { paused })
      toasters[idx] = sanitizeToaster(Object.assign({}, toaster, { trigger: nextTrigger, updatedAt: ts }), {
        fallback: toaster,
        now: ts,
        dataDir,
      })
      const savedCard = await saveSingleToasterConfig(toasters[idx])
      bumpRevision()
      if (!paused && !savedCard.archived && autoStartBackground) {
        await checkEventSchedules().catch(() => {})
      }
      return {
        ok: true,
        revision,
        paused,
        toaster: savedCard,
        instance: savedCard,
        toasters,
        instances: toasters,
      }
    }

    return { ok: false, error: `未知控制动作：${op}` }
  }

  function collectTargetOutputs({ toasterId, outputIds, batchId, folderGroupId, includeStored = false }) {
    const idSet = Array.isArray(outputIds) && outputIds.length > 0 ? new Set(outputIds.map(String)) : null
    const matches = []
    for (const batch of batches) {
      if (!batch) continue
      if (toasterId && batch.toasterId !== toasterId) continue
      if (batchId && batch.id !== batchId) continue
      for (const job of batch.jobs || []) {
        for (const out of job.outputs || []) {
          if (!out || out.status === 'trashed' || out.status === 'moved' || out.status === 'dismissed') continue
          if (!includeStored && out.status !== 'tray' && !idSet && !folderGroupId) continue
          if (idSet && !idSet.has(out.id)) continue
          if (folderGroupId && out.folderGroupId !== folderGroupId) continue
          matches.push({ batch, job, out })
        }
      }
    }
    return matches
  }

  async function resolveTargetWorkspaceEntity(registry, workspaceId, workspacePath) {
    if (!registry) return null
    if (workspaceId && typeof registry.get === 'function') {
      try {
        const hit = registry.get(String(workspaceId))
        if (hit) return hit
      } catch {
        /* fall through */
      }
    }
    if (workspaceId && typeof registry.list === 'function') {
      try {
        const list = registry.list() || []
        const hit = list.find((w) => w && String(w.id || w.workspaceId || '') === String(workspaceId))
        if (hit) return hit
      } catch {
        /* fall through */
      }
    }
    if (workspacePath && typeof registry.resolveByPath === 'function') {
      try {
        const hit = await registry.resolveByPath(workspacePath)
        if (hit) return hit
      } catch {
        /* fall through */
      }
    }
    if (workspacePath && typeof registry.create === 'function') {
      try {
        const created = await registry.create(workspacePath)
        if (created) return created
      } catch {
        /* fall through */
      }
    }
    return null
  }

  async function cloneSessionHistoryViaPersistence({ originalSessionId, workspacePath, workspaceId, title = '' }) {
    const persistence = sessionPersistenceService()
    if (!persistence || typeof persistence.open !== 'function' || typeof persistence.create !== 'function') {
      return null
    }
    const readOnce = async () => {
      const handle = await persistence.open(originalSessionId, 'read')
      try {
        const header = handle && handle.header ? handle.header : null
        const slice = typeof handle.read === 'function' ? await handle.read() : null
        const events = Array.isArray(slice && slice.events) ? slice.events : []
        return { header, events }
      } finally {
        if (handle && typeof handle.close === 'function') {
          await handle.close()
        }
      }
    }
    if (typeof persistence.flush === 'function') {
      try {
        await persistence.flush()
      } catch {
        /* best effort durability barrier */
      }
    }
    const read = await readOnce()
    const srcHeader = read.header
    const rawEvents = read.events
    if (!srcHeader || !Number.isFinite(Number(srcHeader.version)) || rawEvents.length === 0) {
      return null
    }

    const registry = workspaceRegistryService()
    let wsEntity = await resolveTargetWorkspaceEntity(registry, workspaceId, workspacePath)
    let targetCwd = readWorkspacePath(wsEntity, registry) || workspacePath
    if (!wsEntity && targetCwd) {
      try {
        targetCwd = await fsp.realpath(targetCwd)
      } catch {
        /* keep provided path */
      }
    }

    const newSessionId = `session-${crypto.randomUUID()}`
    const newHeader = {
      version: Number(srcHeader.version),
      id: newSessionId,
      createdAt:
        Number.isFinite(Number(srcHeader.createdAt)) && Number(srcHeader.createdAt) > 0
          ? Number(srcHeader.createdAt)
          : now(),
      cwd: targetCwd,
      isSeeded: false,
    }
    const { events: clonedEvents, embeddedTitle } = prepareClonedEvents(rawEvents, null, {
      overrideTitle: title,
      now,
    })
    const seedCut = inheritedSeedCut(clonedEvents)
    newHeader.isSeeded = seedCut >= 0

    const createOptions = { signal: makeTimeoutSignal(20000) }
    if (seedCut >= 0) createOptions.inheritedEventCount = seedCut
    const dstHandle = await persistence.create(newHeader, createOptions)
    try {
      await dstHandle.append(clonedEvents)
      await dstHandle.flush()
    } finally {
      await dstHandle.close()
    }

    const projectionCache = projectionCacheService()
    if (projectionCache && typeof projectionCache.coldSnapshot === 'function') {
      try {
        await Promise.resolve(projectionCache.coldSnapshot(newHeader, seedCut >= 0 ? seedCut : 0, clonedEvents))
      } catch {
        /* best effort projection warmup */
      }
    }

    let attached = false
    if (wsEntity && typeof wsEntity.attachSession === 'function') {
      try {
        await attachSessionExclusive(wsEntity, newSessionId, registry)
        attached = true
      } catch (error) {
        if (registry && typeof registry.resolveByPath === 'function' && targetCwd) {
          try {
            const byPath = await registry.resolveByPath(targetCwd)
            if (byPath && byPath !== wsEntity && typeof byPath.attachSession === 'function') {
              await attachSessionExclusive(byPath, newSessionId, registry)
              wsEntity = byPath
              attached = true
            }
          } catch {
            /* fall through */
          }
        }
        if (!attached) {
          onLog({
            event: 'toaster-promote-attach-warn',
            targetSessionId: newSessionId,
            message: String((error && error.message) || error).slice(0, 160),
          })
        }
      }
    }

    return {
      targetSessionId: newSessionId,
      workspacePath: targetCwd,
      mode: 'native-clone',
      eventCount: clonedEvents.length,
      embeddedTitle,
      attached,
    }
  }

  async function handleOutputs(payload = {}) {
    const blocked = assertEnabled()
    if (blocked) return blocked
    await ensureInit()
    const op = String(payload.op || '')
    const ts = now()

    if (op === 'listFolder') {
      const toasterId = String(payload.toasterId || '')
      const toaster = findToaster(toasterId)
      if (!toaster) return { ok: false, error: '未找到指定面包机' }
      const rawSub = String(payload.subPath || '').trim()
      if (rawSub && (path.isAbsolute(rawSub) || rawSub.split(/[\\/]/).includes('..'))) {
        return { ok: false, error: '非法子目录路径' }
      }
      const limit = Math.max(1, Math.min(200, Math.floor(Number(payload.limit) || 80)))
      const seenAt = Number(seenByToaster[toaster.id]) || 0

      // Index toaster-generated batch outputs for lightweight metadata overlay & custom route merge.
      const metaByNormPath = new Map()
      const allBatchOutputs = []
      for (const batch of batches) {
        if (!batch || batch.toasterId !== toaster.id) continue
        for (const job of batch.jobs || []) {
          for (const out of job.outputs || []) {
            if (!out || !out.path || out.status === 'trashed' || out.status === 'moved' || out.status === 'dismissed') {
              continue
            }
            const norm = normalizeSlashPath(out.path)
            const sourceFolder =
              out.sourceFolder ||
              (out.routeFolderPath ? path.basename(out.routeFolderPath) : '') ||
              out.folderName ||
              (batch.workspacePath ? path.basename(batch.workspacePath) : '')
            const rec = {
              id: out.id,
              name: out.name || path.basename(out.path),
              path: out.path,
              sourceFolder,
              isNew: (Number(out.createdAt) || 0) > seenAt,
              createdAt: Number(out.createdAt) || 0,
              customRouteDir: out.customRouteDir || '',
            }
            if (norm) metaByNormPath.set(norm, rec)
            allBatchOutputs.push(rec)
          }
        }
      }

      const rawOutDir = String(toaster.outputDir || '').trim()
      const wsPath = String(payload.workspacePath || '').trim()
      const isRelativeWithoutWs = Boolean(
        rawOutDir && !PATH_PLACEHOLDER_RE.test(rawOutDir) && !path.isAbsolute(rawOutDir) && !wsPath,
      )
      const isDynamic = !rawOutDir || PATH_PLACEHOLDER_RE.test(rawOutDir) || isRelativeWithoutWs
      if (isDynamic) {
        const verified = []
        const seenNorms = new Set()
        for (let i = allBatchOutputs.length - 1; i >= 0; i -= 1) {
          const rec = allBatchOutputs[i]
          const norm = normalizeSlashPath(rec.path)
          if (!norm || seenNorms.has(norm)) continue
          const st = await fsp.stat(rec.path).catch(() => null)
          if (!st) continue
          seenNorms.add(norm)
          verified.push({
            id: rec.id,
            name: path.basename(rec.path),
            path: rec.path,
            relPath: path.basename(rec.path),
            isDir: st.isDirectory(),
            size: Number(st.size) || 0,
            mtimeMs: Number(st.mtimeMs) || rec.createdAt,
            sourceFolder: rec.sourceFolder || path.basename(path.dirname(rec.path)),
            isNew: rec.isNew,
            customRouteDir: path.dirname(rec.path),
            customRouteDirName: path.basename(path.dirname(rec.path)),
          })
        }
        verified.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))
        const latestParentDir = verified[0] ? path.dirname(verified[0].path) : ''
        return {
          ok: true,
          rootDir: latestParentDir,
          subPath: '',
          isDynamic: true,
          total: verified.length,
          truncated: verified.length > limit,
          entries: verified.slice(0, limit),
          revision,
        }
      }

      const rootDir = path.isAbsolute(rawOutDir)
        ? path.resolve(rawOutDir)
        : resolveToasterPath(rawOutDir, { workspacePath: wsPath, fallbackDir: wsPath })
      const targetDir = rawSub ? path.resolve(rootDir, rawSub) : rootDir
      const relCheck = path.relative(rootDir, targetDir)
      if (relCheck && (relCheck.startsWith('..') || path.isAbsolute(relCheck))) {
        return { ok: false, error: '非法子目录路径' }
      }
      const realRoot = await fsp.realpath(rootDir).catch(() => rootDir)
      const realTargetDir = await fsp.realpath(targetDir).catch(() => null)
      if (realTargetDir) {
        const realRel = path.relative(realRoot, realTargetDir)
        if (realRel && (realRel.startsWith('..') || path.isAbsolute(realRel))) {
          return { ok: false, error: '非法子目录路径' }
        }
      }

      const diskEntries = []
      const seenDiskNorms = new Set()
      let dirents = []
      try {
        dirents = await fsp.readdir(targetDir, { withFileTypes: true })
      } catch {
        dirents = []
      }
      for (const dirent of dirents) {
        if (!dirent || !dirent.name || dirent.name.startsWith('.')) continue
        const full = path.join(targetDir, dirent.name)
        const st = await fsp.stat(full).catch(() => null)
        if (!st) continue
        const norm = normalizeSlashPath(full)
        seenDiskNorms.add(norm)
        const meta = metaByNormPath.get(norm) || null
        let childCount = 0
        if (st.isDirectory()) {
          try {
            const kids = await fsp.readdir(full)
            childCount = kids.filter((k) => k && !k.startsWith('.')).length
          } catch {
            childCount = 0
          }
        }
        diskEntries.push({
          id: (meta && meta.id) || `disk-${normalizeSlashPath(full)}`,
          name: dirent.name,
          path: full,
          relPath: rawSub ? `${rawSub.replace(/\\/g, '/')}/${dirent.name}` : dirent.name,
          isDir: st.isDirectory(),
          size: Number(st.size) || 0,
          mtimeMs: Number(st.mtimeMs) || 0,
          childCount,
          sourceFolder: (meta && meta.sourceFolder) || '',
          isNew: Boolean(meta && meta.isNew),
          customRouteDir: '',
          customRouteDirName: '',
        })
      }
      diskEntries.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
        if (a.isDir) return a.name.localeCompare(b.name, 'zh-CN')
        return (b.mtimeMs || 0) - (a.mtimeMs || 0)
      })

      // Top-level view merges recent custom route.outputDir outputs still present on disk
      // so outputs landing outside card.outputDir stay visible when opening the card popover.
      const customRouteEntries = []
      if (!rawSub) {
        const rootNorm = normalizeSlashPath(rootDir)
        const rootPrefix = rootNorm.endsWith('/') ? rootNorm : rootNorm + '/'
        const seenCustom = new Set()
        for (let i = allBatchOutputs.length - 1; i >= 0; i -= 1) {
          const rec = allBatchOutputs[i]
          const norm = normalizeSlashPath(rec.path)
          if (!norm || seenDiskNorms.has(norm) || seenCustom.has(norm)) continue
          if (norm === rootNorm || norm.startsWith(rootPrefix)) continue
          const st = await fsp.stat(rec.path).catch(() => null)
          if (!st || !st.isFile()) continue
          seenCustom.add(norm)
          const parentDir = path.dirname(rec.path)
          customRouteEntries.push({
            id: rec.id,
            name: path.basename(rec.path),
            path: rec.path,
            relPath: path.basename(rec.path),
            isDir: false,
            size: Number(st.size) || 0,
            mtimeMs: Number(st.mtimeMs) || rec.createdAt,
            childCount: 0,
            sourceFolder: rec.sourceFolder || '',
            isNew: rec.isNew,
            customRouteDir: parentDir,
            customRouteDirName: path.basename(parentDir) || parentDir,
          })
          if (customRouteEntries.length >= 20) break
        }
      }

      const dirs = diskEntries.filter((e) => e.isDir)
      const files = customRouteEntries.concat(diskEntries.filter((e) => !e.isDir))
      const combined = dirs.concat(files)
      return {
        ok: true,
        rootDir,
        subPath: rawSub,
        isDynamic: false,
        total: combined.length,
        truncated: combined.length > limit,
        entries: combined.slice(0, limit),
        revision,
      }
    }

    if (op === 'markSeen') {
      const toasterId = String(payload.toasterId || '')
      if (toasterId) {
        seenByToaster[toasterId] = ts
        for (const n of notifications) {
          if (n && n.toasterId === toasterId) n.read = true
        }
        bumpRevision()
        await persistBatches()
      }
      return { ok: true, revision }
    }

    if (op === 'deleteNotification') {
      const notifId = String(payload.notificationId || payload.id || '')
      const removedSids = []
      if (notifId) {
        const before = notifications.length
        for (const n of notifications) {
          if (n && n.id === notifId && n.sessionId) removedSids.push(n.sessionId)
        }
        notifications = notifications.filter((n) => n && n.id !== notifId)
        if (notifications.length !== before) {
          bumpRevision()
          await persistBatches()
          if (removedSids.length > 0) {
            await cleanupUnreferencedSessions(removedSids, 'notification-delete')
          }
        }
      }
      return { ok: true, revision }
    }

    if (op === 'clearNotifications') {
      const toasterId = String(payload.toasterId || '')
      const before = notifications.length
      const removedSids = []
      for (const n of notifications) {
        if (!n) continue
        if (!toasterId || n.toasterId === toasterId) {
          if (n.sessionId) removedSids.push(n.sessionId)
        }
      }
      notifications = toasterId ? notifications.filter((n) => !n || n.toasterId !== toasterId) : []
      if (notifications.length !== before) {
        bumpRevision()
        await persistBatches()
        if (removedSids.length > 0) {
          await cleanupUnreferencedSessions(removedSids, 'notification-clear')
        }
      }
      return { ok: true, revision }
    }

    if (op === 'store') {
      const targets = collectTargetOutputs(payload)
      if (targets.length === 0) return { ok: true, stored: 0, paths: [], revision }
      const movedPaths = []
      const touchedDirs = new Set()
      const affectedSids = []
      for (const { batch, job, out } of targets) {
        const toaster = findToaster(batch.toasterId)
        if (!toaster) continue
        const destDir = payload.targetDir
          ? job.folderName
            ? path.join(String(payload.targetDir), sanitizeFilename(job.folderName, 'folder'))
            : String(payload.targetDir)
          : resolveStorageDirectory(toaster, batch, job)
        await ensureDirectory(destDir)
        const destPath = await resolveUniquePath(destDir, out.name)
        await copyTree(out.path, destPath, { mode: 'move' })
        out.status = 'stored'
        out.storedPath = destPath
        out.path = destPath
        movedPaths.push(destPath)
        touchedDirs.add(destDir)
        if (job && job.sessionId) affectedSids.push(job.sessionId)
      }
      invalidateFiles(Array.from(touchedDirs).concat(movedPaths))
      bumpRevision()
      await persistBatches()
      if (affectedSids.length > 0) {
        await cleanupUnreferencedSessions(affectedSids, 'output-store')
      }
      return { ok: true, stored: movedPaths.length, paths: movedPaths, revision }
    }

    if (op === 'trash') {
      const directPaths = Array.isArray(payload.paths)
        ? payload.paths.map((p) => String(p || '').trim()).filter(Boolean)
        : []
      const hasExplicitScope = Boolean(
        (Array.isArray(payload.outputIds) && payload.outputIds.length > 0) ||
        payload.batchId ||
        payload.folderGroupId ||
        directPaths.length > 0 ||
        payload.confirmClearAll === true,
      )
      if (!hasExplicitScope) {
        return { ok: false, error: '请指定要移入回收站的输出文件' }
      }
      const targets = collectTargetOutputs(payload)
      const trash = trashService()
      const trashFn =
        trash && typeof trash.trash === 'function'
          ? trash.trash
          : trash && typeof trash.moveToTrash === 'function'
            ? trash.moveToTrash
            : null
      if (!trashFn) {
        return { ok: false, error: '回收站服务不可用' }
      }
      const knownOutputNorms = new Set()
      for (const batch of batches) {
        if (!batch) continue
        if (payload.toasterId && batch.toasterId !== payload.toasterId) continue
        for (const job of batch.jobs || []) {
          for (const out of job.outputs || []) {
            if (out && out.path) knownOutputNorms.add(normalizeSlashPath(out.path))
          }
        }
      }
      const allowedRootDirs = []
      const managedRoot = internalChildDir(dataDir, 'toaster')
      if (managedRoot) allowedRootDirs.push(managedRoot)
      const scopedToaster = payload.toasterId ? findToaster(String(payload.toasterId)) : null
      for (const card of scopedToaster ? [scopedToaster] : toasters) {
        if (card && card.outputDir && !/\{\{/.test(card.outputDir) && path.isAbsolute(card.outputDir)) {
          allowedRootDirs.push(path.resolve(card.outputDir))
        }
      }
      const isPermittedDirectTrashPath = async (rawP) => {
        const norm = normalizeSlashPath(rawP)
        if (!norm) return false
        if (knownOutputNorms.has(norm)) return true
        const realTarget = await fsp.realpath(rawP).catch(() => path.resolve(rawP))
        for (const root of allowedRootDirs) {
          const realRoot = await fsp.realpath(root).catch(() => path.resolve(root))
          const rel = path.relative(realRoot, realTarget)
          if (rel && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            if (managedRoot && realRoot === path.resolve(managedRoot)) {
              const firstSeg = rel.split(/[\\/]/)[0].toLowerCase()
              if (!firstSeg || firstSeg === 'runs') continue
            }
            return true
          }
        }
        return false
      }
      let trashed = 0
      const affectedSids = []
      const trashedNorms = new Set()
      for (const { job, out } of targets) {
        try {
          await trashFn(out.path)
          out.status = 'trashed'
          trashedNorms.add(normalizeSlashPath(out.path))
          trashed += 1
        } catch (error) {
          if (error && error.code === 'ENOENT') {
            out.status = 'trashed'
            trashedNorms.add(normalizeSlashPath(out.path))
            trashed += 1
          }
        }
        if (job && job.sessionId) affectedSids.push(job.sessionId)
      }
      for (const rawP of directPaths) {
        const norm = normalizeSlashPath(rawP)
        if (!norm || trashedNorms.has(norm)) continue
        if (!(await isPermittedDirectTrashPath(rawP))) continue
        try {
          await trashFn(rawP)
          trashedNorms.add(norm)
          trashed += 1
        } catch (error) {
          if (error && error.code === 'ENOENT') {
            trashedNorms.add(norm)
            trashed += 1
          }
        }
      }
      if (trashedNorms.size > 0) {
        for (const batch of batches) {
          if (!batch || (payload.toasterId && batch.toasterId !== payload.toasterId)) continue
          for (const job of batch.jobs || []) {
            for (const out of job.outputs || []) {
              if (out && out.path && trashedNorms.has(normalizeSlashPath(out.path))) {
                out.status = 'trashed'
              }
            }
          }
        }
      }
      bumpRevision()
      await persistBatches()
      if (affectedSids.length > 0) {
        await cleanupUnreferencedSessions(affectedSids, 'output-trash')
      }
      return { ok: true, trashed, revision }
    }

    if (op === 'markMoved') {
      const pathsSet = new Set(
        (Array.isArray(payload.paths) ? payload.paths : []).map(normalizeSlashPath).filter(Boolean),
      )
      const targets = collectTargetOutputs(payload)
      let marked = 0
      const affectedSids = []
      for (const { job, out } of targets) {
        if (pathsSet.size === 0 || pathsSet.has(normalizeSlashPath(out.path))) {
          out.status = 'moved'
          marked += 1
          if (job && job.sessionId) affectedSids.push(job.sessionId)
        }
      }
      if (marked > 0) {
        bumpRevision()
        await persistBatches()
        if (affectedSids.length > 0) {
          await cleanupUnreferencedSessions(affectedSids, 'output-moved')
        }
      }
      return { ok: true, marked, revision }
    }

    if (op === 'prepareFolderDrag') {
      const targets = collectTargetOutputs(payload)
      if (targets.length === 0) return { ok: false, error: '该文件夹分组下没有可拖出的产物' }
      const folderName = sanitizeFilename(
        payload.folderName || (targets[0].out && targets[0].out.folderName) || 'outputs',
        'outputs',
      )
      const bundleRoot = path.join(store.stagingRoot, 'drag-groups', crypto.randomUUID().slice(0, 8), folderName)
      await ensureDirectory(bundleRoot)
      for (const { out } of targets) {
        const dest = await resolveUniquePath(bundleRoot, out.name)
        await copyTree(out.path, dest, { mode: 'copy' })
      }
      return {
        ok: true,
        folderPath: bundleRoot,
        outputIds: targets.map((t) => t.out.id),
      }
    }

    if (op === 'promoteSession') {
      const originalSessionId = String(payload.sessionId || '').trim()
      if (!originalSessionId) return { ok: false, error: '缺少要转正的会话 ID' }
      if (inFlightPromotes.has(originalSessionId)) {
        return inFlightPromotes.get(originalSessionId)
      }
      const task = (async () => {
        const meta = await resolvePromoteMeta(payload)
        if (!meta.ok) return { ok: false, error: meta.error }
        if (meta.alreadyPromoted) {
          return { ok: true, promoted: meta.promoted, alreadyPromoted: true, revision }
        }
        const { matchedBatch, matchedJob, workspacePath, toaster, label, title } = meta
        const controller = sc()

        let targetSessionId = ''
        let resolvedWorkspacePath = workspacePath
        let promoteMode = 'native-clone'
        let clonedEventCount = 0
        let embeddedTitle = false
        try {
          const cloned = await cloneSessionHistoryViaPersistence({
            originalSessionId,
            workspacePath,
            workspaceId: payload.workspaceId || '',
            title,
          })
          if (cloned && cloned.targetSessionId) {
            targetSessionId = cloned.targetSessionId
            resolvedWorkspacePath = cloned.workspacePath || workspacePath
            clonedEventCount = Number(cloned.eventCount) || 0
            embeddedTitle = cloned.embeddedTitle === true
          }
        } catch (error) {
          onLog({
            event: 'toaster-promote-clone-fallback',
            originalSessionId,
            message: String((error && error.message) || error).slice(0, 180),
          })
        }

        if (targetSessionId) {
          if (!embeddedTitle && controller && typeof controller.rename === 'function') {
            try {
              await Promise.resolve(controller.rename({ sessionId: targetSessionId, title }))
            } catch {
              /* best effort */
            }
          }
        } else {
          promoteMode = 'handoff-prompt'
          if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
            return { ok: false, error: 'DSH 会话服务不可用，无法在目标工作区创建接续会话' }
          }

          const inputs = (matchedJob && Array.isArray(matchedJob.inputs) ? matchedJob.inputs : []).filter(
            (it) => it && it.path,
          )
          const activeOutputs = (matchedJob && Array.isArray(matchedJob.outputs) ? matchedJob.outputs : []).filter(
            (out) => out && out.path && out.status !== 'trashed',
          )
          const outputExcerpts = []
          let remainingExcerptChars = PROMOTE_OUTPUT_EXCERPT_CHARS
          for (const out of activeOutputs) {
            if (remainingExcerptChars <= 0) break
            const ext = path.extname(String(out.name || out.path || '')).toLowerCase()
            if (ext && !TEXT_EXCERPT_EXTS.has(ext)) continue
            try {
              const raw = await fsp.readFile(out.path, 'utf8')
              const clean = raw.replace(/\r\n?/g, '\n').trim()
              if (!clean) continue
              const truncated = clean.length > remainingExcerptChars
              const slice = truncated ? clean.slice(0, remainingExcerptChars) : clean
              remainingExcerptChars -= slice.length
              outputExcerpts.push({ name: out.name || path.basename(out.path), text: slice, truncated })
            } catch {
              /* unreadable or moved file */
            }
          }

          let transcriptExcerpt = ''
          if (typeof controller.events === 'function') {
            try {
              const page = await controller.events(
                { address: { kind: 'session', sessionId: originalSessionId }, maxMessages: 40 },
                makeTimeoutSignal(12000),
              )
              transcriptExcerpt = extractSessionTranscriptExcerpt(page, PROMOTE_TRANSCRIPT_EXCERPT_CHARS)
              if (
                transcriptExcerpt &&
                outputExcerpts.length > 0 &&
                !transcriptExcerpt.includes('**用户追问**') &&
                outputExcerpts.some((ex) => ex.text && transcriptExcerpt.includes(ex.text.slice(0, 180)))
              ) {
                transcriptExcerpt = ''
              }
            } catch {
              /* best effort */
            }
          }

          const fallbackRegistry = workspaceRegistryService()
          const fallbackWs = await resolveTargetWorkspaceEntity(
            fallbackRegistry,
            payload.workspaceId || '',
            workspacePath,
          )
          const resolvedWsId =
            (fallbackWs && (fallbackWs.id || fallbackWs.workspaceId)
              ? String(fallbackWs.id || fallbackWs.workspaceId)
              : '') || (payload.workspaceId ? String(payload.workspaceId) : '')
          const createReq = resolvedWsId ? { workspaceId: resolvedWsId } : { cwd: workspacePath }
          const created = await controller.create(createReq, makeTimeoutSignal(15000))
          targetSessionId = created && created.sessionId ? String(created.sessionId) : ''
          if (!targetSessionId) {
            return { ok: false, error: '在目标工作区创建接续会话失败' }
          }
          if (!resolvedWsId && fallbackWs && typeof fallbackWs.attachSession === 'function') {
            await attachSessionExclusive(fallbackWs, targetSessionId, fallbackRegistry).catch(() => {})
          }

          if (typeof controller.rename === 'function') {
            try {
              await Promise.resolve(controller.rename({ sessionId: targetSessionId, title }))
            } catch {
              /* best effort */
            }
          }

          const handoffPrompt = buildPromoteHandoffPrompt({
            toaster,
            toasterName: matchedBatch && matchedBatch.toasterName,
            job: matchedJob || { label },
            inputs,
            outputs: activeOutputs,
            outputExcerpts,
            transcriptExcerpt,
          })

          await controller.prompt(
            {
              sessionId: targetSessionId,
              requestId: `toaster-promote-${crypto.randomUUID().slice(0, 8)}`,
              mode: 'queue',
              content: [{ type: 'text', text: handoffPrompt }],
            },
            makeTimeoutSignal(20000),
          )
        }

        const record = await recordPromotedSession({
          originalSessionId,
          targetSessionId,
          workspacePath: resolvedWorkspacePath,
          workspaceKey: normalizeWorkspaceKey(payload.workspaceKey || resolvedWorkspacePath),
          toasterId: toaster ? toaster.id : String(payload.toasterId || ''),
          title,
          mode: promoteMode,
          eventCount: clonedEventCount,
        })
        // Clean up the old disposable temporary session now that a formal workspace session exists.
        if (targetSessionId && targetSessionId !== originalSessionId) {
          await disposeDisposableSession(originalSessionId, {
            reason: 'promoted-original',
            runDirs: collectRunDirsForSession(originalSessionId),
            clearFromBatches: false,
          }).catch(() => {})
        }
        return { ok: true, promoted: record, mode: promoteMode, revision }
      })()
      inFlightPromotes.set(originalSessionId, task)
      try {
        return await task
      } finally {
        if (inFlightPromotes.get(originalSessionId) === task) {
          inFlightPromotes.delete(originalSessionId)
        }
      }
    }

    if (op === 'clearCancelled') {
      const toasterId = String(payload.toasterId || '')
      const removedSids = []
      for (const batch of batches) {
        if (!batch) continue
        if (toasterId && batch.toasterId !== toasterId) continue
        const kept = []
        for (const j of batch.jobs || []) {
          const drop = Boolean(
            j && j.status === 'cancelled' && !(j.outputs || []).some((o) => o && o.status === 'tray'),
          )
          if (drop) {
            if (j.sessionId) removedSids.push(j.sessionId)
          } else {
            kept.push(j)
          }
        }
        batch.jobs = kept
        recomputeBatchStatus(batch)
      }
      batches = batches.filter((b) => b && Array.isArray(b.jobs) && b.jobs.length > 0)
      bumpRevision()
      await persistBatches()
      if (removedSids.length > 0) {
        await cleanupUnreferencedSessions(removedSids, 'clear-cancelled')
      }
      return { ok: true, revision }
    }

    if (op === 'clearDone') {
      const toasterId = String(payload.toasterId || '')
      const removedSids = []
      batches = batches.filter((batch) => {
        if (!batch) return false
        if (toasterId && batch.toasterId !== toasterId) return true
        const hasActiveOrTray = (batch.jobs || []).some(
          (j) =>
            j.status === 'running' ||
            j.status === 'queued' ||
            j.status === 'pending' ||
            j.status === 'interrupted' ||
            (j.outputs || []).some((o) => o && o.status === 'tray'),
        )
        if (!hasActiveOrTray) {
          for (const j of batch.jobs || []) {
            if (j && j.sessionId) removedSids.push(j.sessionId)
          }
        }
        return hasActiveOrTray
      })
      bumpRevision()
      await persistBatches()
      if (removedSids.length > 0) {
        await cleanupUnreferencedSessions(removedSids, 'clear-done')
      }
      return { ok: true, revision }
    }

    return { ok: false, error: `未知产物操作：${op}` }
  }

  async function handleDock(payload = {}) {
    const blocked = assertEnabled()
    if (blocked) return blocked
    await ensureInit()
    const op = String(payload.op || 'list')
    const wsKey = normalizeWorkspaceKey(payload.dockKey || payload.workspaceKey || payload.workspacePath || '')

    if (op === 'pin') {
      const paths = Array.isArray(payload.paths) ? payload.paths : payload.path ? [payload.path] : []
      const existing = partitionPinnedDockItems(Array.isArray(dock.global) ? dock.global : [])
      const existingNorms = new Set(existing.map((item) => normalizeSlashPath(item && item.path)).filter(Boolean))
      const pinnedNorms = new Set()
      const newlyAdded = []
      for (const rawPath of paths) {
        const cleanPath = String(rawPath || '').trim()
        const norm = normalizeSlashPath(cleanPath)
        if (!norm) continue
        pinnedNorms.add(norm)
        if (existingNorms.has(norm)) continue
        existingNorms.add(norm)
        let isDir = Boolean(payload.dir)
        try {
          const st = await fsp.stat(cleanPath)
          isDir = st.isDirectory()
        } catch {
          /* keep hinted dir flag */
        }
        newlyAdded.push({
          id: `dock-${crypto.randomUUID().slice(0, 8)}`,
          path: cleanPath,
          name: path.basename(cleanPath) || cleanPath,
          dir: isDir,
          pinned: false,
          pinnedAt: now(),
        })
      }
      const pinnedPrefix = existing.filter((item) => item && item.pinned)
      const unpinnedTail = existing.filter((item) => item && !item.pinned)
      dock.global = pinnedPrefix.concat(newlyAdded, unpinnedTail)
      if (pinnedNorms.size > 0 && Array.isArray(dock.history)) {
        dock.history = dock.history.filter((item) => !pinnedNorms.has(normalizeSlashPath(item && item.path)))
      }
      dock = await store.writeDock(dock)
      bumpRevision()
      return { ok: true, added: newlyAdded.length, revision }
    }

    if (op === 'togglePin') {
      const targetNorm = payload.path ? normalizeSlashPath(payload.path) : ''
      const targetId = String(payload.id || '')
      const list = partitionPinnedDockItems(Array.isArray(dock.global) ? dock.global : [])
      const idx = list.findIndex(
        (item) =>
          Boolean(item) &&
          ((targetId && item.id === targetId) || (targetNorm && normalizeSlashPath(item.path) === targetNorm)),
      )
      if (idx < 0) {
        return { ok: false, error: '未找到要置顶的停放文件' }
      }
      const target = Object.assign({}, list[idx], { pinned: !Boolean(list[idx].pinned) })
      const rest = list.slice(0, idx).concat(list.slice(idx + 1))
      const pinnedRest = rest.filter((item) => item && item.pinned)
      const unpinnedRest = rest.filter((item) => item && !item.pinned)
      dock.global = pinnedRest.concat([target], unpinnedRest)
      dock = await store.writeDock(dock)
      bumpRevision()
      return { ok: true, pinned: Boolean(target.pinned), revision }
    }

    if (op === 'unpin') {
      const targetNorm = payload.path ? normalizeSlashPath(payload.path) : ''
      const targetId = String(payload.id || '')
      const removed = []
      const kept = []
      for (const item of Array.isArray(dock.global) ? dock.global : []) {
        const isMatch =
          Boolean(item) &&
          ((targetId && item.id === targetId) || (targetNorm && normalizeSlashPath(item.path) === targetNorm))
        if (isMatch) removed.push(item)
        else if (item) kept.push(item)
      }
      dock.global = kept
      if (removed.length > 0) {
        const ts = now()
        const nextHistory = Array.isArray(dock.history) ? dock.history.slice() : []
        for (const item of removed) {
          const norm = normalizeSlashPath(item.path)
          if (!norm) continue
          const existingIdx = nextHistory.findIndex((h) => h && normalizeSlashPath(h.path) === norm)
          if (existingIdx >= 0) nextHistory.splice(existingIdx, 1)
          nextHistory.unshift({
            id: item.id,
            path: item.path,
            name: item.name || path.basename(item.path) || item.path,
            dir: Boolean(item.dir),
            pinnedAt: Number(item.pinnedAt) || ts,
            unpinnedAt: ts,
          })
        }
        dock.history = nextHistory.slice(0, MAX_DOCK_HISTORY)
      }
      dock = await store.writeDock(dock)
      bumpRevision()
      return { ok: true, revision }
    }

    if (op === 'clearHistory') {
      dock.history = []
      dock = await store.writeDock(dock)
      bumpRevision()
      return { ok: true, revision }
    }

    if (op === 'toggleGlobal') {
      // Dock is unified global-only; keep op as an idempotent no-op for RPC compatibility.
      return { ok: true, isGlobal: true, revision }
    }

    if (op === 'reorder' && Array.isArray(payload.orderIds)) {
      const orderMap = new Map(payload.orderIds.map((id, i) => [String(id), i]))
      const next = (Array.isArray(dock.global) ? dock.global : []).slice()
      next.sort(
        (a, b) => (orderMap.has(a.id) ? orderMap.get(a.id) : 999) - (orderMap.has(b.id) ? orderMap.get(b.id) : 999),
      )
      dock.global = partitionPinnedDockItems(next)
      dock = await store.writeDock(dock)
      bumpRevision()
      return { ok: true, revision }
    }

    const liveDock = await resolveLiveDockSnapshot()
    return {
      ok: true,
      global: liveDock.global,
      history: liveDock.history,
      workspace: [],
      workspaceKey: wsKey,
      revision,
    }
  }

  /**
   * Synchronously close active `fs.watch` handles on any watched directory that matches
   * or lies inside `paths`, preventing Windows `EBUSY`/`EPERM` during move/rename/delete.
   */
  function prepareFileMutation(paths) {
    if (!initialized || disposed) return { released: 0 }
    const list = (Array.isArray(paths) ? paths : paths ? [paths] : [])
      .map((p) => String(p || '').trim())
      .filter(Boolean)
    if (list.length === 0) return { released: 0 }
    let released = 0
    for (const [routeId, entry] of Array.from(activeWatchers.entries())) {
      if (!entry || !entry.folderPath) continue
      if (list.some((target) => isSameOrChildPath(entry.folderPath, target))) {
        closeWatcherForRoute(routeId)
        released += 1
      }
    }
    return { released }
  }

  /**
   * Cascade in-app file/folder moves, renames, and deletions to Toaster watch routes
   * and global Dock + history entries (intentionally leaving `outputDir` untouched).
   * Always re-syncs watchers at the end so handles pre-released on failed ops recover.
   */
  async function onFilesMutated(detail = {}) {
    if (!isActive() || disposed) return { ok: false, skipped: true }
    await ensureInit()
    const ts = now()
    const movedPairs = (Array.isArray(detail && detail.moved) ? detail.moved : [])
      .map((pair) => ({
        from: String((pair && pair.from) || '').trim(),
        to: String((pair && pair.to) || '').trim(),
      }))
      .filter((pair) => pair.from && pair.to && normalizeSlashPath(pair.from) !== normalizeSlashPath(pair.to))
    const deletedPaths = (Array.isArray(detail && detail.deleted) ? detail.deleted : [])
      .map((p) => String(p || '').trim())
      .filter(Boolean)

    const dirtyToasters = new Map()
    const updatedRoutes = []
    let runtimeDirty = false
    let dockDirty = false
    const stats = {
      routesUpdated: 0,
      routesPausedDeleted: 0,
      routesPausedCycle: 0,
      dockUpdated: 0,
      dockRemoved: 0,
      directTriggered: 0,
    }

    const cascadeDockMove = (items, from, to) => {
      let changed = false
      let updated = 0
      const out = []
      const seen = new Set()
      for (const item of Array.isArray(items) ? items : []) {
        if (!item || !item.path) continue
        const rewritten = rewritePathPrefix(item.path, from, to)
        let nextItem = item
        if (rewritten && normalizeSlashPath(rewritten) !== normalizeSlashPath(item.path)) {
          nextItem = Object.assign({}, item, {
            path: rewritten,
            name: path.basename(rewritten) || rewritten,
          })
          changed = true
          updated += 1
        }
        const key = normalizeSlashPath(nextItem.path)
        if (!key || seen.has(key)) {
          changed = true
          continue
        }
        seen.add(key)
        out.push(nextItem)
      }
      return { items: out, changed, updated }
    }

    for (const { from, to } of movedPairs) {
      for (const toaster of toasters) {
        if (!toaster || !Array.isArray(toaster.watchRoutes)) continue
        for (const route of toaster.watchRoutes) {
          if (!route || !route.folderPath) continue
          const nextFolder = rewritePathPrefix(route.folderPath, from, to)
          if (!nextFolder || normalizeSlashPath(nextFolder) === normalizeSlashPath(route.folderPath)) continue
          closeWatcherForRoute(route.id)
          route.folderPath = nextFolder
          route.folderKey = normalizeSlashPath(nextFolder)
          const rewrittenWs = route.workspacePath ? rewritePathPrefix(route.workspacePath, from, to) : null
          if (rewrittenWs) {
            route.workspacePath = rewrittenWs
            route.workspaceKey = normalizeWorkspaceKey(rewrittenWs)
          } else if (!route.workspacePath || !isSameOrChildPath(nextFolder, route.workspacePath)) {
            route.workspacePath = path.dirname(nextFolder)
            route.workspaceKey = normalizeWorkspaceKey(route.workspacePath)
          }
          route.updatedAt = ts
          toaster.updatedAt = ts
          dirtyToasters.set(toaster.id, toaster)
          updatedRoutes.push({ toaster, route })
          stats.routesUpdated += 1
        }
      }

      const gRes = cascadeDockMove(dock.global, from, to)
      if (gRes.changed) {
        dock.global = gRes.items
        dockDirty = true
        stats.dockUpdated += gRes.updated
      }
      const hRes = cascadeDockMove(dock.history, from, to)
      if (hRes.changed) {
        dock.history = hRes.items
        dockDirty = true
      }
    }

    for (const deletedPath of deletedPaths) {
      for (const toaster of toasters) {
        if (!toaster || !Array.isArray(toaster.watchRoutes)) continue
        for (const route of toaster.watchRoutes) {
          if (!route || !route.folderPath) continue
          if (!isSameOrChildPath(route.folderPath, deletedPath)) continue
          closeWatcherForRoute(route.id)
          if (route.enabled || route.pausedReason !== '监听目录已删除，已自动暂停') {
            route.enabled = false
            route.pausedReason = '监听目录已删除，已自动暂停'
            route.updatedAt = ts
            toaster.updatedAt = ts
            dirtyToasters.set(toaster.id, toaster)
            runtimeDirty = true
            stats.routesPausedDeleted += 1
          }
        }
      }

      const prevGlobalLen = (Array.isArray(dock.global) ? dock.global : []).length
      dock.global = (Array.isArray(dock.global) ? dock.global : []).filter(
        (item) => item && item.path && !isSameOrChildPath(item.path, deletedPath),
      )
      if (dock.global.length !== prevGlobalLen) {
        dockDirty = true
        stats.dockRemoved += prevGlobalLen - dock.global.length
      }

      const prevHistLen = (Array.isArray(dock.history) ? dock.history : []).length
      dock.history = (Array.isArray(dock.history) ? dock.history : []).filter(
        (item) => item && item.path && !isSameOrChildPath(item.path, deletedPath),
      )
      if (dock.history.length !== prevHistLen) {
        dockDirty = true
      }
    }

    if (updatedRoutes.length > 0) {
      let dagCheck = validateUnifiedPipelineDag(toasters)
      let safety = 0
      while (!dagCheck.ok && safety < updatedRoutes.length + 2) {
        safety += 1
        const cycleSet = new Set(
          Array.isArray(dagCheck.cycle) ? dagCheck.cycle.map((c) => normalizeSlashPath(String(c || ''))) : [],
        )
        let target = null
        for (let i = updatedRoutes.length - 1; i >= 0; i -= 1) {
          const entry = updatedRoutes[i]
          if (!entry || !entry.route || !entry.route.enabled) continue
          if (
            cycleSet.size > 0 &&
            (cycleSet.has(entry.route.folderKey) || cycleSet.has(normalizeSlashPath(entry.route.folderPath)))
          ) {
            target = entry
            break
          }
          if (!target) target = entry
        }
        if (!target) break
        target.route.enabled = false
        target.route.pausedReason = '移动后与输出目录形成循环，已自动暂停'
        target.route.updatedAt = ts
        target.toaster.updatedAt = ts
        closeWatcherForRoute(target.route.id)
        dirtyToasters.set(target.toaster.id, target.toaster)
        runtimeDirty = true
        stats.routesPausedCycle += 1
        dagCheck = validateUnifiedPipelineDag(toasters)
      }
    }

    if (dirtyToasters.size > 0) {
      for (const dirty of dirtyToasters.values()) {
        await saveSingleToasterConfig(dirty)
      }
    }
    if (runtimeDirty || dirtyToasters.size > 0) {
      await persistRuntimeState()
    }
    if (dockDirty) {
      dock = await store.writeDock(dock)
    }
    if (autoStartBackground && isActive() && !disposed) {
      syncAllWatchers()
    }
    if (dirtyToasters.size > 0 || runtimeDirty || dockDirty) {
      bumpRevision()
    }

    // Immediate in-plugin drop/copy/move trigger: bypass OS fs.watch debounce
    // for files directly added or moved into an active watched folder.
    const candidatePaths = []
    const seenCandidates = new Set()
    const pushCandidate = (rawPath) => {
      const clean = String(rawPath || '').trim()
      if (!clean) return
      const key = normalizeSlashPath(clean)
      if (!key || seenCandidates.has(key)) return
      seenCandidates.add(key)
      candidatePaths.push({ filePath: clean, fileKey: key, parentKey: normalizeSlashPath(path.dirname(clean)) })
    }
    for (const p of Array.isArray(detail && detail.added) ? detail.added : []) pushCandidate(p)
    for (const pair of movedPairs) pushCandidate(pair.to)

    if (candidatePaths.length > 0 && isActive() && !disposed) {
      // Collect all direct-trigger matches and cancel ALL pending OS watch timers
      // synchronously BEFORE awaiting any file stat/hash/enqueue so later items in
      // a multi-file batch cannot race against an expiring fs.watch debounce timer.
      const matchedTasks = []
      for (const candidate of candidatePaths) {
        if (!candidate.parentKey) continue
        for (const toaster of toasters.slice()) {
          if (!toaster || toaster.archived || !Array.isArray(toaster.watchRoutes)) continue
          for (const route of toaster.watchRoutes) {
            if (!route || route.hidden || !route.enabled || route.tripped || !route.folderKey) continue
            if (route.folderKey !== candidate.parentKey) continue
            const timerKey = `${route.id}::${candidate.fileKey}`
            const pendingTimer = watchDebounceTimers.get(timerKey)
            if (pendingTimer) {
              clearTimeout(pendingTimer)
              watchDebounceTimers.delete(timerKey)
            }
            matchedTasks.push({ toasterId: toaster.id, routeId: route.id, filePath: candidate.filePath })
          }
        }
      }
      for (const task of matchedTasks) {
        if (disposed || !isActive()) break
        try {
          const triggered = await processWatchedFile(task.toasterId, task.routeId, task.filePath, {
            triggerSource: 'drop-direct',
          })
          if (triggered) stats.directTriggered += 1
        } catch (error) {
          onLog({
            event: 'toaster-direct-drop-error',
            toasterId: task.toasterId,
            routeId: task.routeId,
            message: String((error && error.message) || error).slice(0, 160),
          })
        }
      }
    }

    return Object.assign({ ok: true, revision }, stats)
  }

  function pendingInboxItems() {
    if (!initialized || !isActive()) return []
    const items = []
    for (const batch of batches) {
      if (!batch) continue
      const toaster = findToaster(batch.toasterId)
      const toasterLabel = toaster ? `${toaster.icon || '🍞'} ${toaster.name}` : batch.toasterName || '面包机'
      for (const job of batch.jobs || []) {
        if (!job || job.status !== 'pending' || !job.sessionId) continue
        items.push({
          sessionId: job.sessionId,
          workspaceId: '',
          workspaceTitle: `面包机 · ${toasterLabel}`,
          workspacePath: '',
          sessionTitle: job.label || toasterLabel,
          isSubagent: false,
          parentSessionId: null,
          subagentLabel: null,
          subagentName: null,
          pendingInput: job.pendingInput || { kind: 'approval' },
          updatedAt: Number(job.updatedAt) || now(),
        })
      }
    }
    return items
  }

  async function resolvePromoteMeta(payload = {}) {
    await ensureInit()
    const originalSessionId = String(payload.sessionId || '').trim()
    if (!originalSessionId) return { ok: false, error: '缺少要转正的会话 ID' }
    let matchedBatch = null
    let matchedJob = null
    for (const batch of batches) {
      for (const job of (batch && batch.jobs) || []) {
        if (job && (job.sessionId === originalSessionId || job.lastSessionId === originalSessionId)) {
          matchedBatch = batch
          matchedJob = job
          break
        }
      }
      if (matchedJob) break
    }
    const workspacePath = String(
      payload.targetWorkspacePath || payload.workspacePath || (matchedBatch && matchedBatch.workspacePath) || '',
    ).trim()
    if (!workspacePath) return { ok: false, error: '缺少目标工作区路径，请在文件窗口中执行转正' }
    const workspaceKey = normalizeWorkspaceKey(payload.workspaceKey || workspacePath)

    const existing = promotedSessions[originalSessionId]
    const isHiddenSession =
      typeof deps.isSessionHidden === 'function' && existing && existing.targetSessionId
        ? Boolean(deps.isSessionHidden(existing.targetSessionId))
        : false
    if (
      existing &&
      existing.targetSessionId &&
      !isHiddenSession &&
      normalizeWorkspaceKey(existing.workspacePath) === workspaceKey &&
      payload.forceNew !== true
    ) {
      return { ok: true, alreadyPromoted: true, promoted: existing, originalSessionId, workspacePath, workspaceKey }
    }

    const toaster = findToaster(String(payload.toasterId || (matchedBatch && matchedBatch.toasterId) || ''))
    const rawTitle = String(payload.title || '').trim()
    const label = String(payload.label || (matchedJob && matchedJob.label) || '').trim()
    const defaultTitle = toaster
      ? `${toaster.icon || '🍞'} ${toaster.name}${label ? ' · ' + label : ''}`
      : label || '面包机会话'
    const title = (rawTitle || defaultTitle).slice(0, 120)
    return {
      ok: true,
      alreadyPromoted: false,
      originalSessionId,
      matchedBatch,
      matchedJob,
      toaster,
      toasterId: toaster ? toaster.id : String(payload.toasterId || ''),
      label,
      title,
      workspacePath,
      workspaceKey,
    }
  }

  async function recordPromotedSession(info = {}) {
    await ensureInit()
    const originalSessionId = String(info.originalSessionId || '').trim()
    const targetSessionId = String(info.targetSessionId || '').trim()
    if (!originalSessionId || !targetSessionId) return null
    const record = {
      originalSessionId,
      sessionId: targetSessionId,
      targetSessionId,
      workspacePath: String(info.workspacePath || ''),
      workspaceKey: normalizeWorkspaceKey(info.workspaceKey || info.workspacePath || ''),
      toasterId: String(info.toasterId || ''),
      title: String(info.title || ''),
      mode: String(info.mode || 'native-clone'),
      promotedAt: now(),
    }
    promotedSessions[originalSessionId] = record
    bumpRevision()
    await persistBatches()
    try {
      onSessionPromoted(record)
    } catch {
      /* best effort */
    }
    onLog({
      event: 'toaster-session-promoted',
      originalSessionId,
      targetSessionId,
      toasterId: record.toasterId,
      mode: record.mode,
      eventCount: Number(info.eventCount) || 0,
    })
    return record
  }

  async function unrecordPromotedSession(originalSessionId) {
    await ensureInit()
    const sid = String(originalSessionId || '').trim()
    if (!sid || !Object.prototype.hasOwnProperty.call(promotedSessions, sid)) return false
    delete promotedSessions[sid]
    bumpRevision()
    await persistBatches()
    return true
  }

  function promotedInfoOf(sessionId) {
    if (!sessionId) return null
    return promotedSessions[String(sessionId)] || null
  }

  function syncActiveState(active) {
    if (disposed) return
    if (!active) {
      if (schedulerTimer) {
        clearInterval(schedulerTimer)
        schedulerTimer = 0
      }
      for (const routeId of Array.from(activeWatchers.keys())) {
        closeWatcherForRoute(routeId)
      }
      for (const timer of watchDebounceTimers.values()) {
        clearTimeout(timer)
      }
      watchDebounceTimers.clear()
      return
    }
    if (!initialized) return
    syncAllWatchers()
    if (autoStartBackground) startScheduler()
  }

  function dispose() {
    disposed = true
    if (schedulerTimer) {
      clearInterval(schedulerTimer)
      schedulerTimer = 0
    }
    for (const routeId of Array.from(activeWatchers.keys())) {
      closeWatcherForRoute(routeId)
    }
    for (const timer of watchDebounceTimers.values()) {
      clearTimeout(timer)
    }
    watchDebounceTimers.clear()
    inFlightWatchedFiles.clear()
    suppressedWatchDirs.clear()
    recentAutoOutputs.clear()
    if (testRunAbortController) {
      try {
        testRunAbortController.abort()
      } catch {
        /* best effort */
      }
      testRunAbortController = null
    }
    if (activeTestRun) {
      const prev = activeTestRun
      activeTestRun = null
      if (prev.sessionId) cancelSessionSafe(sc(), prev.sessionId)
      fsp.rm(store.testRunDir(prev.runId), { recursive: true, force: true }).catch(() => {})
      fsp.rm(store.jobRunDir(prev.jobId), { recursive: true, force: true }).catch(() => {})
    }
    for (const ac of jobControllers.values()) {
      try {
        ac.abort()
      } catch {
        /* best effort */
      }
    }
    jobControllers.clear()
    runningByToaster.clear()
    inFlightPromotes.clear()
    fsp.rm(store.stagingRoot, { recursive: true, force: true }).catch(() => {})
  }

  return {
    start: () => ensureInit(),
    dispose,
    syncActiveState,
    getState,
    reloadConfigs,
    saveToaster,
    updatePlacement,
    handleWatch,
    inspectDrop,
    enqueue,
    control,
    handleOutputs,
    handleDock,
    prepareFileMutation,
    beginInAppWrite,
    endInAppWrite,
    onFilesMutated,
    checkWatchRoutesHealth,
    checkEventSchedules,
    scanWatchRoute,
    scanFolderInstance,
    pendingInboxItems,
    promotedInfoOf,
    resolvePromoteMeta,
    recordPromotedSession,
    unrecordPromotedSession,
    getActiveSessionIds: () => Array.from(collectActiveReferencedSessionIds()),
    getPromotedTargetSessionIds: () => Array.from(promotedTargetSessionIds()),
    store,
  }
}

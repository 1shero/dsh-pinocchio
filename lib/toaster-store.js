/**
 * Persistent storage, per-toaster formatted config repository, volatile runtime state,
 * deduplication ledger, staging paths, filename templating, and pipeline DAG cycle
 * validation for M9.7 Toaster & File Dock (v5 per-card layout).
 *
 * Disk layout under `<DATA_DIR>/toaster/`:
 * - `toasters/<cardDir>/toaster.json`: per-toaster formatted declarative setting file
 *   (co-located with optional custom code files such as `./handler.mjs` or `./transform.py`)
 * - `runtime-state.json`: volatile per-toaster & per-route runtime state (watch baselines,
 *   scan/trigger timestamps, circuit-breaker trip flags, schedule state, topbar dismissal)
 * - `placements.json`: global rail UI preferences (`railPrefs`) + per-card layout (`cards`:
 *   `order`, `railPinned`, `topbarPinned`, `archived`)
 * - `dock.json`: global pinned file/folder references + recent unpinned history (pure Pin pointers)
 * - `ledger.json`: dedup history keyed by `(toasterId, fingerprint, versionHash)`
 * - `batches.json`: batches, jobs, outputs, and notification history
 *
 * Strictly separate from managed card output folders under `<DATA_DIR>/internal-workspace/toaster/`.
 *
 * Zero module-level mutable state.
 */
import crypto from 'node:crypto'
import { existsSync, promises as fsp } from 'node:fs'
import path from 'node:path'
import {
  internalChildDir,
  internalTempRunDir,
  internalToasterRunDir,
  isAnyToasterRunPath,
} from './internal-workspaces.js'
import { createLegacyToasterMigrator } from './toaster-migration.js'

export const SCHEMA_VERSION = 5
export const TOASTERS_DIRNAME = 'toasters'
export const TOASTER_CONFIG_FILENAME = 'toaster.json'
export const TOASTER_RUNS_DIRNAME = 'toaster-runs'
export const MAX_PER_TOASTER_CONCURRENCY = 5
export const LARGE_BATCH_CONFIRM_THRESHOLD = 20
export const MAX_CHAIN_DEPTH = 5
export const MAX_STORED_BATCHES = 120
export const MAX_LEDGER_ENTRIES = 2000
export const MAX_NOTIFICATIONS = 200
export const MAX_DOCK_HISTORY = 24
export const DOCK_HISTORY_DISPLAY_LIMIT = 7
export const DEFAULT_WATCH_DEBOUNCE_MS = 2000
export const NO_UPDATE_TOKEN = '[NO_UPDATE]'
export const CODE_MODES = Object.freeze(['none', 'script-only', 'pre-script', 'post-script'])
export const CODE_RUNTIMES = Object.freeze(['node', 'python', 'pwsh'])
export const PATH_PLACEHOLDERS = Object.freeze([
  { token: '{{source_dir}}', label: '📂 原文件同目录' },
  { token: '{{parent_dir}}', label: '⬆️ 上级文件夹' },
  { token: '{{workspace_dir}}', label: '🏠 当前工作区' },
])

/**
 * Resolve a storage directory template that may contain path placeholders
 * (`{{source_dir}}`, `{{parent_dir}}`, `{{workspace_dir}}`), a relative subpath,
 * or an absolute filesystem path.
 */
export function resolveToasterPath(rawTemplate, context = {}) {
  const tpl = String(rawTemplate == null ? '' : rawTemplate).trim()
  const sourceDir = String(context.sourceDir || '').trim()
  const watchFolderPath = String(context.watchFolderPath || '').trim()
  const workspacePath = String(context.workspacePath || '').trim()
  const fallbackDir = String(context.fallbackDir || '').trim()

  const effectiveSource = sourceDir || watchFolderPath || workspacePath || fallbackDir
  const effectiveParent = effectiveSource ? path.dirname(effectiveSource) : fallbackDir
  const effectiveWorkspace =
    workspacePath || (watchFolderPath ? path.dirname(watchFolderPath) : '') || sourceDir || fallbackDir

  if (!tpl) return effectiveWorkspace || effectiveSource || fallbackDir

  const hasPlaceholder = /\{\{(?:source_dir|parent_dir|workspace_dir)\}\}/i.test(tpl)
  if (hasPlaceholder) {
    let resolved = tpl
      .replace(/\{\{source_dir\}\}/gi, () => effectiveSource)
      .replace(/\{\{parent_dir\}\}/gi, () => effectiveParent)
      .replace(/\{\{workspace_dir\}\}/gi, () => effectiveWorkspace)
    resolved = resolved.replace(/[/\\]+/g, path.sep)
    return path.resolve(resolved)
  }
  if (path.isAbsolute(tpl)) return path.resolve(tpl)
  const base = effectiveWorkspace || effectiveSource || fallbackDir
  return base ? path.resolve(base, tpl) : path.resolve(tpl)
}

const SAMPLE_HASH_THRESHOLD_BYTES = 16 * 1024 * 1024
const SAMPLE_CHUNK_BYTES = 64 * 1024
const WINDOWS_ILLEGAL_NAME_RE = /[<>:"/\\|?*\x00-\x1f]/g
const RESERVED_MANAGED_DIR_RE = /^(runs|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const PATH_PLACEHOLDER_RE = /\{\{(?:source_dir|parent_dir|workspace_dir)\}\}/i

/** Sanitize a toaster name into a collision-free managed directory under `<DATA_DIR>/internal-workspace/toaster/`. */
export function allocateManagedOutputDir(dataDir, name, existingDirs = []) {
  const toasterRoot = internalChildDir(dataDir, 'toaster')
  if (!toasterRoot) return ''
  let safe = String(name == null ? '' : name)
    .replace(WINDOWS_ILLEGAL_NAME_RE, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 64)
  if (!safe) safe = '未命名面包机'
  if (RESERVED_MANAGED_DIR_RE.test(safe)) safe = `card-${safe}`
  const used = new Set(
    (Array.isArray(existingDirs) ? existingDirs : []).map((d) => normalizeSlashPath(d)).filter(Boolean),
  )
  let candidate = path.join(toasterRoot, safe)
  let seq = 2
  while ((used.has(normalizeSlashPath(candidate)) || existsSync(candidate)) && seq < 500) {
    candidate = path.join(toasterRoot, `${safe} (${seq})`)
    seq += 1
  }
  return candidate
}

/**
 * Strict containment verification using `fsp.realpath` (when paths exist) so
 * junctions or symlinks inside a managed output dir cannot escape `toasterRoot`.
 */
export async function canTrashManagedOutputDirReal(toaster, dataDir) {
  if (!canTrashManagedOutputDir(toaster, dataDir)) return false
  const toasterRoot = internalChildDir(dataDir, 'toaster')
  const raw = typeof toaster.outputDir === 'string' ? toaster.outputDir.trim() : ''
  try {
    const [realRoot, realTarget] = await Promise.all([
      fsp.realpath(toasterRoot).catch(() => path.resolve(toasterRoot)),
      fsp.realpath(raw),
    ])
    const rel = path.relative(realRoot, realTarget)
    if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return false
    const firstSeg = rel.split(/[\\/]/)[0].toLowerCase()
    if (!firstSeg || firstSeg === 'runs') return false
    return true
  } catch {
    return false
  }
}

/**
 * Strict safety check for `removeToaster({ trashManagedDir: true })`:
 * returns true ONLY when `toaster.managedOutputDir === true` AND `outputDir`
 * resolves strictly inside `<DATA_DIR>/internal-workspace/toaster/` while NOT
 * targeting the workspace root itself, `runs`, or anything inside `runs/`.
 */
export function canTrashManagedOutputDir(toaster, dataDir) {
  if (!toaster || toaster.managedOutputDir !== true) return false
  const raw = typeof toaster.outputDir === 'string' ? toaster.outputDir.trim() : ''
  if (!raw || PATH_PLACEHOLDER_RE.test(raw)) return false
  const toasterRoot = internalChildDir(dataDir, 'toaster')
  if (!toasterRoot) return false
  const resolvedRoot = path.resolve(toasterRoot)
  const resolvedOut = path.resolve(raw)
  const rel = path.relative(resolvedRoot, resolvedOut)
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return false
  const firstSeg = rel.split(/[\\/]/)[0].toLowerCase()
  if (!firstSeg || firstSeg === 'runs') return false
  return true
}

/** Resolve the effective output directory template/path for a watch route or its owning toaster. */
export function effectiveRouteOutputDir(toaster, route = null) {
  const routeOut = route && typeof route.outputDir === 'string' ? route.outputDir.trim() : ''
  if (routeOut) return routeOut
  if (route && route.outputMode === 'store' && typeof route.storeDir === 'string' && route.storeDir.trim()) {
    return route.storeDir.trim()
  }
  const cardOut = toaster && typeof toaster.outputDir === 'string' ? toaster.outputDir.trim() : ''
  if (cardOut) return cardOut
  if (toaster && toaster.outputMode === 'same-dir') return '{{source_dir}}'
  return toaster && typeof toaster.storeDir === 'string' ? toaster.storeDir.trim() : ''
}

export const TOASTER_COLOR_PRESETS = Object.freeze([
  '#f59e0b', // amber
  '#38bdf8', // sky
  '#34d399', // emerald
  '#a78bfa', // violet
  '#fb7185', // rose
  '#22d3ee', // cyan
  '#fb923c', // orange
  '#94a3b8', // slate
])

export const DEFAULT_PAPER_PROMPT = [
  '请仔细阅读提供的论文或文档，并编写一份结构清晰、信息高密度的 Markdown 深度总结。',
  '',
  '请尽量涵盖以下章节（使用与原文一致的语言，或以中文总结并保留关键英文专业术语）：',
  '1. **基本信息**：标题、作者/机构（若可见）、发表年份/场景、一句话核心结论',
  '2. **研究动机与核心问题**：现有方法痛点与本文试图解决的关键挑战',
  '3. **核心方法 / 架构创新**：关键思路、算法/系统设计要点与直觉解释',
  '4. **主要实验与核心结论**：关键数据、对比基线与消融结论（保留具体数字）',
  '5. **局限性与启发**：论文局限、潜在应用场景及值得延伸思考的问题',
  '',
  '输入文件：',
  '{{input_paths}}',
  '',
  '输出要求：请务必使用写文件工具将完整 Markdown 总结直接写入 `{{output_file}}`（输出目录：`{{output_dir}}`），写入完成后在最终回复中简短确认已生成的文件路径即可。',
].join('\n')

export const DEFAULT_PAPER_TOASTER = Object.freeze({
  id: 'preset-paper-summary',
  name: '论文总结',
  icon: '📄',
  color: '#f59e0b',
  description: '自动阅读单篇或多篇论文并提炼动机、方法、核心实验结论与局限性，输出结构化 Markdown 笔记。',
  engine: 'agent', // 'agent' | 'llm' | 'code'
  batchMode: 'per-file', // 'per-file' | 'merged'
  inputMode: 'file', // 'file' | 'event' (S2)
  model: '', // empty => auto-resolve DeepSeek Flash
  effort: '', // empty => lowest effort for chosen model
  permission: '', // empty => host default
  useSourceWorkspaceCwd: false,
  prompt: DEFAULT_PAPER_PROMPT,
  // Reserved custom code extension interface (co-located `entry` script + legacy inline `script`).
  code: Object.freeze({
    mode: 'none', // 'none' | 'script-only' | 'pre-script' | 'post-script'
    runtime: 'node', // 'node' | 'python' | 'pwsh'
    entry: '', // relative file path inside card config dir, e.g. './handler.mjs'
    script: '',
  }),
  fileFilter: Object.freeze({
    extensions: Object.freeze(['.pdf', '.md', '.txt', '.docx', '.pptx', '.doc', '.rtf', '.html']),
    excludeGlobs: Object.freeze([]),
    maxSizeMb: 100,
  }),
  outputMode: 'tray', // 'tray' | 'store' | 'same-dir'
  storeDir: 'Toaster/论文总结',
  outputFilenameTemplate: '{{stem}}.summary.md',
  mergedFilenameTemplate: '{{folder_or_toaster}}_{{date}}.summary.md',
  deliveryMode: 'file', // 'file' | 'notification' | 'hybrid' (S2)
  trigger: Object.freeze({
    kind: 'manual', // 'manual' | 'daily-open' | 'interval' (S2)
    dailyOnOpen: false,
    intervalMinutes: 0,
    cooldownMinutes: 15,
  }),
  pinned: true,
  topbarPinned: false,
  archived: false,
  muted: false,
  order: 0,
  createdAt: 0,
  updatedAt: 0,
})

function sha1(value) {
  return crypto
    .createHash('sha1')
    .update(String(value == null ? '' : value))
    .digest('hex')
}

function sha256(value) {
  return crypto
    .createHash('sha256')
    .update(String(value == null ? '' : value))
    .digest('hex')
}

export function normalizeSlashPath(value) {
  const raw = String(value == null ? '' : value).trim()
  if (!raw) return ''
  let resolved
  try {
    resolved = path.resolve(raw)
  } catch {
    resolved = raw
  }
  const unc = /^\\\\/.test(resolved) || /^\/\//.test(resolved)
  const forward = resolved.replace(/\\/g, '/')
  let normalized = unc ? '//' + forward.replace(/^\/+/, '').replace(/\/+/g, '/') : forward.replace(/\/+/g, '/')
  while (normalized.length > 1 && normalized.endsWith('/')) {
    if (/^[a-zA-Z]:\/$/.test(normalized)) break
    if (unc && /^\/\/[^/]+\/[^/]+$/.test(normalized.slice(0, -1))) {
      normalized = normalized.slice(0, -1)
      break
    }
    normalized = normalized.slice(0, -1)
  }
  return normalized.toLowerCase()
}

export function normalizeWorkspaceKey(value) {
  return normalizeSlashPath(value)
}

/**
 * True when `targetPath` is the same filesystem location as `basePath` or a descendant inside it.
 * Enforces a path-separator boundary so `D:\WS\A` never matches `D:\WS\AB`.
 */
export function isSameOrChildPath(targetPath, basePath) {
  const normTarget = normalizeSlashPath(targetPath)
  const normBase = normalizeSlashPath(basePath)
  if (!normTarget || !normBase) return false
  if (normTarget === normBase) return true
  const prefix = normBase.endsWith('/') ? normBase : `${normBase}/`
  return normTarget.startsWith(prefix)
}

/**
 * Rewrite `targetPath` when `fromPath` has moved/renamed to `toPath`.
 * Returns the rewritten absolute path (preserving child subpath casing), or `null` if unaffected.
 */
export function rewritePathPrefix(targetPath, fromPath, toPath) {
  const rawTarget = String(targetPath == null ? '' : targetPath).trim()
  const rawFrom = String(fromPath == null ? '' : fromPath).trim()
  const rawTo = String(toPath == null ? '' : toPath).trim()
  if (!rawTarget || !rawFrom || !rawTo) return null
  const normTarget = normalizeSlashPath(rawTarget)
  const normFrom = normalizeSlashPath(rawFrom)
  if (!normTarget || !normFrom) return null
  const resolvedTo = path.resolve(rawTo)
  if (normTarget === normFrom) return resolvedTo
  const prefix = normFrom.endsWith('/') ? normFrom : `${normFrom}/`
  if (!normTarget.startsWith(prefix)) return null
  const resolvedFrom = path.resolve(rawFrom)
  const resolvedTarget = path.resolve(rawTarget)
  const rel = path.relative(resolvedFrom, resolvedTarget)
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return path.join(resolvedTo, rel)
  }
  const suffix = normTarget.slice(prefix.length)
  return suffix ? path.join(resolvedTo, ...suffix.split('/')) : resolvedTo
}

/** Absolute path of the hidden isolated Agent cwd root under DATA_DIR. */
export function toasterRunsDir(dataDir) {
  if (!dataDir || typeof dataDir !== 'string' || !dataDir.trim()) return ''
  return path.resolve(dataDir, TOASTER_RUNS_DIRNAME)
}

/**
 * True iff `targetPath` equals or lies inside `<dataDir>/toaster-runs`.
 * Case-insensitive with boundary check so sibling directories never false-match.
 */
export function isHiddenToasterPath(targetPath, dataDir) {
  return isAnyToasterRunPath(targetPath, dataDir)
}

export function sanitizeHexColor(value, fallback = '#f59e0b') {
  const raw = String(value == null ? '' : value).trim()
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) return raw.toLowerCase()
  if (/^#[0-9a-fA-F]{3}$/.test(raw)) {
    const r = raw[1]
    const g = raw[2]
    const b = raw[3]
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase()
  }
  return fallback
}

export function sanitizeExtensions(raw) {
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,;，；]+/) : []
  const seen = new Set()
  const out = []
  for (const item of items) {
    let ext = String(item == null ? '' : item)
      .trim()
      .toLowerCase()
      .replace(/^\*+/, '')
    if (!ext || ext === '.*' || ext === '.') continue
    if (!ext.startsWith('.')) ext = '.' + ext
    if (!/^\.[a-z0-9._-]{1,20}$/.test(ext)) continue
    if (seen.has(ext)) continue
    seen.add(ext)
    out.push(ext)
  }
  return out
}

export function sanitizeCodeConfig(rawCode) {
  const src = rawCode && typeof rawCode === 'object' ? rawCode : {}
  const mode = src.mode === 'script-only' || src.mode === 'pre-script' || src.mode === 'post-script' ? src.mode : 'none'
  const runtime = src.runtime === 'python' || src.runtime === 'pwsh' ? src.runtime : 'node'
  const rawEntry = typeof src.entry === 'string' ? src.entry.replace(/\0/g, '').trim().slice(0, 200) : ''
  const entry = rawEntry.replace(/\\/g, '/')
  const script = typeof src.script === 'string' ? src.script.slice(0, 64000) : ''
  return { mode, runtime, entry, script }
}

/**
 * Resolve a toaster's relative `code.entry` strictly inside its per-card config directory.
 * Rejects absolute paths and `..` traversal escaping the card directory.
 */
export function resolveCardCodeEntryPath(cardDir, entry) {
  const dir = typeof cardDir === 'string' ? cardDir.trim() : ''
  const relEntry = typeof entry === 'string' ? entry.replace(/\0/g, '').trim() : ''
  if (!dir || !relEntry) return ''
  if (path.isAbsolute(relEntry)) return ''
  const resolvedRoot = path.resolve(dir)
  const resolvedTarget = path.resolve(resolvedRoot, relEntry)
  const rel = path.relative(resolvedRoot, resolvedTarget)
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return ''
  return resolvedTarget
}

export function safeCardDirName(rawId) {
  let safe = String(rawId == null ? '' : rawId)
    .replace(WINDOWS_ILLEGAL_NAME_RE, '_')
    .replace(/\s+/g, '-')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 64)
  if (!safe) safe = `toaster-${crypto.randomUUID().slice(0, 8)}`
  if (RESERVED_MANAGED_DIR_RE.test(safe)) safe = `card-${safe}`
  return safe
}

export function sanitizeToaster(raw, options = {}) {
  const base = options.fallback || DEFAULT_PAPER_TOASTER
  const src = raw && typeof raw === 'object' ? raw : {}
  const nowTs = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const id =
    typeof src.id === 'string' && src.id.trim()
      ? src.id.trim().slice(0, 64)
      : `toaster-${crypto.randomUUID().slice(0, 8)}`
  const name =
    typeof src.name === 'string' && src.name.trim() ? src.name.trim().slice(0, 48) : base.name || '未命名面包机'
  const engine = src.engine === 'llm' || src.engine === 'code' ? src.engine : 'agent'
  const batchMode = src.batchMode === 'merged' ? 'merged' : 'per-file'
  const inputMode = src.inputMode === 'event' ? 'event' : 'file'
  const outputMode = src.outputMode === 'store' || src.outputMode === 'same-dir' ? src.outputMode : 'tray'
  const deliveryMode = src.deliveryMode === 'notification' || src.deliveryMode === 'hybrid' ? src.deliveryMode : 'file'
  const code = sanitizeCodeConfig(src.code)
  const rawFilter = src.fileFilter && typeof src.fileFilter === 'object' ? src.fileFilter : {}
  const extensions =
    rawFilter.extensions !== undefined
      ? sanitizeExtensions(rawFilter.extensions)
      : sanitizeExtensions(
          (base.fileFilter && base.fileFilter.extensions) || DEFAULT_PAPER_TOASTER.fileFilter.extensions,
        )
  const excludeGlobs = Array.isArray(rawFilter.excludeGlobs)
    ? rawFilter.excludeGlobs
        .map((g) => String(g || '').trim())
        .filter(Boolean)
        .slice(0, 32)
    : []
  const maxSizeRaw = Number(rawFilter.maxSizeMb)
  const maxSizeMb = Number.isFinite(maxSizeRaw) && maxSizeRaw > 0 ? Math.min(2048, Math.round(maxSizeRaw)) : 100
  const rawTrigger = src.trigger && typeof src.trigger === 'object' ? src.trigger : {}
  const triggerKind = rawTrigger.kind === 'daily-open' || rawTrigger.kind === 'interval' ? rawTrigger.kind : 'manual'

  const rawOutputDir = typeof src.outputDir === 'string' ? src.outputDir.trim().slice(0, 260) : ''
  const rawStoreDir =
    typeof src.storeDir === 'string' && src.storeDir.trim()
      ? src.storeDir.trim().slice(0, 260)
      : `Toaster/${name.replace(WINDOWS_ILLEGAL_NAME_RE, '_')}`
  let outputDir = rawOutputDir
  let managedOutputDir = false
  if (outputDir) {
    managedOutputDir =
      src.managedOutputDir === true &&
      !PATH_PLACEHOLDER_RE.test(outputDir) &&
      (!options.dataDir || canTrashManagedOutputDir({ managedOutputDir: true, outputDir }, options.dataDir))
  } else if (src.outputMode === 'same-dir') {
    outputDir = '{{source_dir}}'
    managedOutputDir = false
  } else if (src.outputMode === 'store' && typeof src.storeDir === 'string' && src.storeDir.trim()) {
    outputDir = src.storeDir.trim().slice(0, 260)
    managedOutputDir = false
  } else if (options.dataDir) {
    outputDir = allocateManagedOutputDir(options.dataDir, name, options.existingDirs)
    managedOutputDir = true
  } else {
    outputDir = rawStoreDir
    managedOutputDir = Boolean(src.managedOutputDir) && !PATH_PLACEHOLDER_RE.test(outputDir)
  }

  const railPinned = src.railPinned !== undefined ? Boolean(src.railPinned) : Boolean(src.pinned)
  const dismissedTopbarAt =
    Number.isFinite(Number(src.dismissedTopbarAt)) && Number(src.dismissedTopbarAt) > 0
      ? Number(src.dismissedTopbarAt)
      : 0
  const lastActivityAt =
    Number.isFinite(Number(src.lastActivityAt)) && Number(src.lastActivityAt) > 0 ? Number(src.lastActivityAt) : 0

  const clean = {
    id,
    name,
    icon: typeof src.icon === 'string' && src.icon.trim() ? src.icon.trim().slice(0, 8) : base.icon || '🍞',
    color: sanitizeHexColor(src.color, base.color || '#f59e0b'),
    description: typeof src.description === 'string' ? src.description.trim().slice(0, 240) : '',
    engine,
    batchMode,
    inputMode,
    model: typeof src.model === 'string' ? src.model.trim().slice(0, 120) : '',
    effort: typeof src.effort === 'string' ? src.effort.trim().slice(0, 40) : '',
    permission: typeof src.permission === 'string' ? src.permission.trim().slice(0, 60) : '',
    useSourceWorkspaceCwd: Boolean(src.useSourceWorkspaceCwd),
    prompt: typeof src.prompt === 'string' ? src.prompt : base.prompt || '',
    code,
    fileFilter: {
      extensions,
      excludeGlobs,
      maxSizeMb,
    },
    outputDir,
    managedOutputDir,
    outputMode,
    storeDir: outputDir || rawStoreDir,
    outputFilenameTemplate:
      typeof src.outputFilenameTemplate === 'string' && src.outputFilenameTemplate.trim()
        ? src.outputFilenameTemplate.trim().slice(0, 120)
        : '{{stem}}.summary.md',
    mergedFilenameTemplate:
      typeof src.mergedFilenameTemplate === 'string' && src.mergedFilenameTemplate.trim()
        ? src.mergedFilenameTemplate.trim().slice(0, 120)
        : '{{folder_or_toaster}}_{{date}}.summary.md',
    deliveryMode,
    trigger: {
      kind: triggerKind,
      dailyOnOpen: Boolean(rawTrigger.dailyOnOpen),
      intervalMinutes:
        Number.isFinite(Number(rawTrigger.intervalMinutes)) && Number(rawTrigger.intervalMinutes) > 0
          ? Math.min(10080, Math.floor(Number(rawTrigger.intervalMinutes)))
          : 0,
      cooldownMinutes:
        Number.isFinite(Number(rawTrigger.cooldownMinutes)) && Number(rawTrigger.cooldownMinutes) >= 0
          ? Math.min(1440, Math.floor(Number(rawTrigger.cooldownMinutes)))
          : 15,
      paused: Boolean(rawTrigger.paused),
    },
    railPinned,
    pinned: railPinned,
    topbarPinned: Boolean(src.topbarPinned),
    dismissedTopbarAt,
    lastActivityAt,
    archived: Boolean(src.archived),
    muted: Boolean(src.muted),
    toastEnabled: src.toastEnabled !== false,
    watchRoutes: Array.isArray(src.watchRoutes)
      ? src.watchRoutes.map((r) => sanitizeWatchRoute(r, { now: nowTs })).filter(Boolean)
      : [],
    scheduleState: sanitizeScheduleState(src.scheduleState),
    order: Number.isFinite(Number(src.order)) ? Math.floor(Number(src.order)) : 0,
    createdAt: Number.isFinite(Number(src.createdAt)) && Number(src.createdAt) > 0 ? Number(src.createdAt) : nowTs,
    updatedAt: Number.isFinite(Number(src.updatedAt)) && Number(src.updatedAt) > 0 ? Number(src.updatedAt) : nowTs,
  }
  const fallbackTrusted = options.fallback && typeof options.fallback === 'object' ? options.fallback : null
  const trustedConfigDirRaw =
    typeof options.configDir === 'string' && options.configDir.trim()
      ? options.configDir.trim()
      : fallbackTrusted && typeof fallbackTrusted.configDir === 'string'
        ? fallbackTrusted.configDir.trim()
        : ''
  const trustedConfigDir = trustedConfigDirRaw ? path.resolve(trustedConfigDirRaw) : ''
  const trustedConfigPathRaw =
    typeof options.configPath === 'string' && options.configPath.trim()
      ? options.configPath.trim()
      : fallbackTrusted && typeof fallbackTrusted.configPath === 'string'
        ? fallbackTrusted.configPath.trim()
        : ''
  const trustedConfigPath = trustedConfigPathRaw
    ? path.resolve(trustedConfigPathRaw)
    : trustedConfigDir
      ? path.join(trustedConfigDir, TOASTER_CONFIG_FILENAME)
      : ''
  const rawTrustedCodeEntry =
    typeof options.codeEntryPath === 'string' && options.codeEntryPath.trim()
      ? options.codeEntryPath.trim()
      : fallbackTrusted && typeof fallbackTrusted.codeEntryPath === 'string' && fallbackTrusted.codeEntryPath.trim()
        ? fallbackTrusted.codeEntryPath.trim()
        : trustedConfigDir
          ? resolveCardCodeEntryPath(trustedConfigDir, code.entry)
          : ''
  const configDir = trustedConfigDir
  const configPath = trustedConfigPath
  const codeEntryPath = rawTrustedCodeEntry
    ? trustedConfigDir
      ? resolveCardCodeEntryPath(trustedConfigDir, path.relative(trustedConfigDir, rawTrustedCodeEntry)) || ''
      : ''
    : ''
  const codeEntryHash =
    typeof options.codeEntryHash === 'string'
      ? options.codeEntryHash
      : typeof src._codeEntryHash === 'string'
        ? src._codeEntryHash
        : ''
  if (configDir) clean.configDir = configDir
  if (configPath) clean.configPath = configPath
  if (codeEntryPath) clean.codeEntryPath = codeEntryPath
  if (codeEntryHash) clean._codeEntryHash = codeEntryHash
  clean.versionHash = computeToasterVersionHash(clean, { codeEntryHash })
  return clean
}

export function sanitizeWatchRoute(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null
  const folderPath = typeof raw.folderPath === 'string' ? raw.folderPath.trim() : ''
  if (!folderPath) return null
  const folderKey = normalizeSlashPath(raw.folderKey || folderPath)
  const nowTs = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const tripped = Boolean(raw.tripped)
  const hidden = Boolean(raw.hidden)
  const enabled = tripped || hidden ? false : raw.enabled !== false
  const mode = raw.mode === 'backfill' ? 'backfill' : 'incremental'
  const outputMode = raw.outputMode === 'store' ? 'store' : raw.outputMode === 'same-dir' ? 'same-dir' : 'tray'
  const storeDir = typeof raw.storeDir === 'string' ? raw.storeDir.trim().slice(0, 260) : ''
  const outputDir =
    typeof raw.outputDir === 'string'
      ? raw.outputDir.trim().slice(0, 260)
      : outputMode === 'store' && storeDir
        ? storeDir
        : ''
  const workspacePath = typeof raw.workspacePath === 'string' ? raw.workspacePath.trim() : ''
  const workspaceKey = normalizeWorkspaceKey(raw.workspaceKey || workspacePath || path.dirname(folderPath))
  const baselineFiles = Array.isArray(raw.baselineFiles)
    ? Array.from(new Set(raw.baselineFiles.map((s) => String(s || '').trim()).filter(Boolean))).slice(0, 5000)
    : []
  return {
    id:
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim().slice(0, 64)
        : `route-${crypto.randomUUID().slice(0, 8)}`,
    folderPath,
    folderKey,
    workspaceKey,
    workspacePath: workspacePath || path.dirname(folderPath),
    enabled,
    tripped,
    hidden,
    pausedReason: typeof raw.pausedReason === 'string' ? raw.pausedReason.trim().slice(0, 160) : '',
    mode,
    outputDir,
    outputMode,
    storeDir: outputDir || storeDir,
    baselineAt: Number.isFinite(Number(raw.baselineAt)) && Number(raw.baselineAt) > 0 ? Number(raw.baselineAt) : nowTs,
    baselineFiles,
    lastScanAt: Number.isFinite(Number(raw.lastScanAt)) && Number(raw.lastScanAt) > 0 ? Number(raw.lastScanAt) : 0,
    lastTriggeredAt:
      Number.isFinite(Number(raw.lastTriggeredAt)) && Number(raw.lastTriggeredAt) > 0 ? Number(raw.lastTriggeredAt) : 0,
    createdAt: Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Number(raw.createdAt) : nowTs,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : nowTs,
  }
}

export function localDateKey(ts = Date.now()) {
  const d = new Date(Number.isFinite(Number(ts)) ? Number(ts) : Date.now())
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** True when an assistant reply signals "nothing new to alert" (`[NO_UPDATE]`). */
export function isNoUpdateReply(text) {
  const trimmed = String(text == null ? '' : text).trim()
  if (!trimmed) return false
  if (trimmed.toUpperCase() === NO_UPDATE_TOKEN) return true
  if (/^\[NO_UPDATE\](?:[\s：:.,。!！-]*)$/i.test(trimmed)) return true
  if (/(?:^|\r?\n)\s*\[NO_UPDATE\]\s*(?:\r?\n|$)/i.test(trimmed)) return true
  return false
}

export function fileBaselineSignature(name, size, mtimeMs) {
  const safeName = String(name || '')
    .trim()
    .toLowerCase()
  const safeSize = Number.isFinite(Number(size)) ? Math.max(0, Math.floor(Number(size))) : 0
  const safeMtime = Number.isFinite(Number(mtimeMs)) ? Math.round(Number(mtimeMs)) : 0
  return `${safeName}|${safeSize}|${safeMtime}`
}

export function sanitizeScheduleState(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    lastRunAt: Number.isFinite(Number(src.lastRunAt)) && Number(src.lastRunAt) > 0 ? Number(src.lastRunAt) : 0,
    lastDailyKey: typeof src.lastDailyKey === 'string' ? src.lastDailyKey.trim().slice(0, 20) : '',
    lastSilentAt:
      Number.isFinite(Number(src.lastSilentAt)) && Number(src.lastSilentAt) > 0 ? Number(src.lastSilentAt) : 0,
  }
}

export function sanitizePlacementCard(raw, fallbackOrder = 0) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const railPinned = src.railPinned !== undefined ? Boolean(src.railPinned) : Boolean(src.pinned)
  return {
    order: Number.isFinite(Number(src.order)) ? Math.floor(Number(src.order)) : Math.floor(Number(fallbackOrder) || 0),
    railPinned,
    topbarPinned: Boolean(src.topbarPinned),
    archived: Boolean(src.archived),
  }
}

export function sanitizeRouteRuntimeState(raw, options = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const nowTs = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const baselineFiles = Array.isArray(src.baselineFiles)
    ? Array.from(new Set(src.baselineFiles.map((s) => String(s || '').trim()).filter(Boolean))).slice(0, 5000)
    : []
  return {
    baselineAt: Number.isFinite(Number(src.baselineAt)) && Number(src.baselineAt) > 0 ? Number(src.baselineAt) : nowTs,
    baselineFiles,
    lastScanAt: Number.isFinite(Number(src.lastScanAt)) && Number(src.lastScanAt) > 0 ? Number(src.lastScanAt) : 0,
    lastTriggeredAt:
      Number.isFinite(Number(src.lastTriggeredAt)) && Number(src.lastTriggeredAt) > 0 ? Number(src.lastTriggeredAt) : 0,
    tripped: Boolean(src.tripped),
    pausedReason: typeof src.pausedReason === 'string' ? src.pausedReason.trim().slice(0, 160) : '',
  }
}

export function sanitizeRuntimeState(raw, options = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const rawToasters = src.toasters && typeof src.toasters === 'object' ? src.toasters : {}
  const toasters = {}
  for (const [tid, entry] of Object.entries(rawToasters)) {
    const id = String(tid || '').trim()
    if (!id || !entry || typeof entry !== 'object') continue
    const routes = {}
    if (entry.routes && typeof entry.routes === 'object') {
      for (const [rid, rState] of Object.entries(entry.routes)) {
        const routeId = String(rid || '').trim()
        if (!routeId || !rState || typeof rState !== 'object') continue
        routes[routeId] = sanitizeRouteRuntimeState(rState, options)
      }
    }
    toasters[id] = {
      scheduleState: sanitizeScheduleState(entry.scheduleState),
      lastActivityAt:
        Number.isFinite(Number(entry.lastActivityAt)) && Number(entry.lastActivityAt) > 0
          ? Number(entry.lastActivityAt)
          : 0,
      dismissedTopbarAt:
        Number.isFinite(Number(entry.dismissedTopbarAt)) && Number(entry.dismissedTopbarAt) > 0
          ? Number(entry.dismissedTopbarAt)
          : 0,
      routes,
    }
  }
  return {
    version: 1,
    updatedAt: Number.isFinite(Number(src.updatedAt)) && Number(src.updatedAt) > 0 ? Number(src.updatedAt) : 0,
    toasters,
  }
}

/** Declarative watch route persisted inside `<cardDir>/toaster.json` (no volatile runtime state). */
export function extractDeclarativeRoute(route) {
  const r = route && typeof route === 'object' ? route : {}
  return {
    id: r.id,
    folderPath: r.folderPath,
    folderKey: r.folderKey,
    workspaceKey: r.workspaceKey,
    workspacePath: r.workspacePath,
    // Keep declarative `enabled` untouched when temporarily disabled solely by a runtime circuit-breaker trip.
    enabled: r.tripped ? true : Boolean(r.enabled),
    hidden: Boolean(r.hidden),
    mode: r.mode === 'backfill' ? 'backfill' : 'incremental',
    outputDir: r.outputDir || '',
    outputMode: r.outputMode === 'store' ? 'store' : r.outputMode === 'same-dir' ? 'same-dir' : 'tray',
    storeDir: r.storeDir || r.outputDir || '',
    createdAt: r.createdAt || 0,
    updatedAt: r.updatedAt || 0,
  }
}

/** Pure declarative toaster setting JSON persisted to `<cardDir>/toaster.json`. */
export function extractDeclarativeToaster(toaster) {
  const t = toaster && typeof toaster === 'object' ? toaster : {}
  return {
    schemaVersion: SCHEMA_VERSION,
    id: t.id,
    name: t.name,
    icon: t.icon,
    color: t.color,
    description: t.description,
    engine: t.engine,
    batchMode: t.batchMode,
    inputMode: t.inputMode,
    model: t.model,
    effort: t.effort,
    permission: t.permission,
    useSourceWorkspaceCwd: Boolean(t.useSourceWorkspaceCwd),
    prompt: t.prompt,
    code: sanitizeCodeConfig(t.code),
    fileFilter: t.fileFilter,
    outputDir: t.outputDir,
    managedOutputDir: Boolean(t.managedOutputDir),
    outputMode: t.outputMode,
    storeDir: t.storeDir,
    outputFilenameTemplate: t.outputFilenameTemplate,
    mergedFilenameTemplate: t.mergedFilenameTemplate,
    deliveryMode: t.deliveryMode,
    trigger: t.trigger,
    muted: Boolean(t.muted),
    toastEnabled: t.toastEnabled !== false,
    watchRoutes: (Array.isArray(t.watchRoutes) ? t.watchRoutes : []).map(extractDeclarativeRoute),
    createdAt: t.createdAt || 0,
    updatedAt: t.updatedAt || 0,
  }
}

/** Snapshot volatile runtime state from live hydrated toasters (prunes removed cards & routes). */
export function extractRuntimeStateFromToasters(toasters, options = {}) {
  const nowTs = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const map = {}
  for (const t of Array.isArray(toasters) ? toasters : []) {
    if (!t || !t.id) continue
    const routes = {}
    for (const r of Array.isArray(t.watchRoutes) ? t.watchRoutes : []) {
      if (!r || !r.id) continue
      routes[r.id] = sanitizeRouteRuntimeState(r, { now: nowTs })
    }
    map[t.id] = {
      scheduleState: sanitizeScheduleState(t.scheduleState),
      lastActivityAt:
        Number.isFinite(Number(t.lastActivityAt)) && Number(t.lastActivityAt) > 0 ? Number(t.lastActivityAt) : 0,
      dismissedTopbarAt:
        Number.isFinite(Number(t.dismissedTopbarAt)) && Number(t.dismissedTopbarAt) > 0
          ? Number(t.dismissedTopbarAt)
          : 0,
      routes,
    }
  }
  return { version: 1, updatedAt: nowTs, toasters: map }
}

/** Snapshot per-card UI placement map (`placements.json.cards`) from live hydrated toasters. */
export function extractPlacementCardsFromToasters(toasters) {
  const cards = {}
  const list = Array.isArray(toasters) ? toasters : []
  for (let idx = 0; idx < list.length; idx += 1) {
    const t = list[idx]
    if (!t || !t.id) continue
    cards[t.id] = sanitizePlacementCard(
      {
        order: idx,
        railPinned: t.railPinned !== undefined ? Boolean(t.railPinned) : Boolean(t.pinned),
        topbarPinned: Boolean(t.topbarPinned),
        archived: Boolean(t.archived),
      },
      idx,
    )
  }
  return cards
}

/** Stable version fingerprint of the toaster's processing behavior (changes invalidate dedup). */
export function computeToasterVersionHash(toaster, options = {}) {
  const t = toaster && typeof toaster === 'object' ? toaster : {}
  const code = t.code && typeof t.code === 'object' ? t.code : {}
  const codeEntryHash =
    typeof options.codeEntryHash === 'string'
      ? options.codeEntryHash
      : typeof t._codeEntryHash === 'string'
        ? t._codeEntryHash
        : ''
  return sha1(
    JSON.stringify({
      engine: t.engine || 'agent',
      batchMode: t.batchMode || 'per-file',
      prompt: String(t.prompt || ''),
      codeMode: code.mode || 'none',
      codeRuntime: code.runtime || 'node',
      codeEntry: String(code.entry || ''),
      codeEntryHash,
      codeScript: String(code.script || ''),
      model: String(t.model || ''),
      effort: String(t.effort || ''),
      outputFilenameTemplate: String(t.outputFilenameTemplate || ''),
      mergedFilenameTemplate: String(t.mergedFilenameTemplate || ''),
    }),
  ).slice(0, 16)
}

/**
 * Compute a deterministic content hash for arbitrary file types (PDF, PPT,
 * video, Markdown, etc.). Files <= 16MB use full SHA-256; larger media files
 * combine exact byte size + head/middle/tail 64KB slices so hashing stays fast.
 */
export async function computeFileContentHash(filePath) {
  const stat = await fsp.stat(filePath)
  const size = Number(stat.size) || 0
  if (size <= SAMPLE_HASH_THRESHOLD_BYTES) {
    const buf = await fsp.readFile(filePath)
    return 'full:' + crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32)
  }
  const fh = await fsp.open(filePath, 'r')
  try {
    const hash = crypto.createHash('sha256')
    hash.update(`size:${size}|`)
    const positions = [
      0,
      Math.max(0, Math.floor(size / 2 - SAMPLE_CHUNK_BYTES / 2)),
      Math.max(0, size - SAMPLE_CHUNK_BYTES),
    ]
    const chunk = Buffer.alloc(SAMPLE_CHUNK_BYTES)
    for (const pos of positions) {
      const { bytesRead } = await fh.read(chunk, 0, SAMPLE_CHUNK_BYTES, pos)
      if (bytesRead > 0) hash.update(chunk.subarray(0, bytesRead))
    }
    return 'sample:' + hash.digest('hex').slice(0, 32)
  } finally {
    await fh.close()
  }
}

/** Sorted multi-file set fingerprint for merged single-session dedup. */
export function computeSetFingerprint(hashes) {
  const sorted = (Array.isArray(hashes) ? hashes : [])
    .map((h) => String(h || ''))
    .filter(Boolean)
    .sort()
  return 'set:' + sha256(sorted.join('|')).slice(0, 32)
}

/** True when a file matches a toaster's configured extension & size filter. */
export function matchesFileFilter(filePath, sizeBytes, filter) {
  const name = path.basename(String(filePath || ''))
  if (!name) return false
  const lower = name.toLowerCase()
  // Ignore common incomplete download / temp files automatically.
  if (lower.endsWith('.crdownload') || lower.endsWith('.part') || lower.endsWith('.tmp') || lower.startsWith('~$')) {
    return false
  }
  const rule = filter && typeof filter === 'object' ? filter : {}
  const maxMb = Number(rule.maxSizeMb)
  if (
    Number.isFinite(maxMb) &&
    maxMb > 0 &&
    Number.isFinite(Number(sizeBytes)) &&
    Number(sizeBytes) > maxMb * 1024 * 1024
  ) {
    return false
  }
  const exts = Array.isArray(rule.extensions) ? rule.extensions : []
  if (exts.length > 0) {
    const ext = path.extname(lower)
    if (!exts.includes(ext)) return false
  }
  const excludes = Array.isArray(rule.excludeGlobs) ? rule.excludeGlobs : []
  for (const rawPattern of excludes) {
    const pattern = String(rawPattern || '').trim()
    if (!pattern || pattern.length > 128) continue
    const collapsed = pattern.replace(/\*+/g, '*')
    const wildcardCount = (collapsed.match(/\*/g) || []).length
    if (wildcardCount > 8) continue
    const regexStr =
      '^' +
      collapsed
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.') +
      '$'
    try {
      if (new RegExp(regexStr, 'i').test(name)) return false
    } catch {
      /* ignore invalid exclude pattern */
    }
  }
  return true
}

export function formatDateParts(ts = Date.now()) {
  const d = new Date(ts)
  const pad = (n) => String(n).padStart(2, '0')
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`,
  }
}

export function sanitizeFilename(raw, fallback = 'output.md') {
  const cleaned = String(raw == null ? '' : raw)
    .replace(WINDOWS_ILLEGAL_NAME_RE, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
  if (!cleaned) return fallback
  return cleaned.slice(0, 140)
}

export function renderOutputFilename(template, vars = {}) {
  const raw = String(template || '{{stem}}.summary.md')
  const { date, time } = formatDateParts(vars.now || Date.now())
  const map = {
    stem: String(vars.stem || 'output'),
    name: String(vars.name || 'output'),
    folder_name: String(vars.folderName || ''),
    toaster_name: String(vars.toasterName || 'toaster'),
    folder_or_toaster: String(vars.folderName || vars.toasterName || 'toaster'),
    date: String(vars.date || date),
    time: String(vars.time || time),
    count: String(vars.count || 1),
  }
  const replaced = raw.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_, key) => {
    const k = String(key || '').toLowerCase()
    return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : ''
  })
  const safe = sanitizeFilename(replaced, `${map.stem}.summary.md`)
  return path.extname(safe) ? safe : `${safe}.md`
}

/** Find a collision-free destination path by appending ` (1)`, ` (2)`... */
export async function resolveUniquePath(targetDir, desiredName) {
  const safeName = sanitizeFilename(desiredName, 'output.md')
  const ext = path.extname(safeName)
  const stem = ext ? safeName.slice(0, -ext.length) : safeName
  let candidate = path.join(targetDir, safeName)
  let seq = 0
  while (seq < 500) {
    try {
      await fsp.lstat(candidate)
      seq += 1
      candidate = path.join(targetDir, `${stem} (${seq})${ext}`)
    } catch (error) {
      if (error && error.code === 'ENOENT') return candidate
      throw error
    }
  }
  return path.join(targetDir, `${stem}-${crypto.randomUUID().slice(0, 6)}${ext}`)
}

/**
 * Validate multi-watcher guardrails & DAG cycles for S2 folder watching and
 * chained automation pipelines (`watchedDir -> toaster -> autoOutputDir`):
 * 1. Multi-watcher folder (>= 2 bindings) forbids `outputMode === 'same-dir'`.
 * 2. Self-watched folder (`outputDir === watchedDir` or `same-dir` on watched folder) rejected.
 * 3. Directed cycles across folders & toasters (`A -> B -> A`) rejected with conflict chain.
 */
export function validatePipelineDag(toasters, watchers) {
  const toasterById = new Map()
  for (const t of Array.isArray(toasters) ? toasters : []) {
    if (t && t.id) toasterById.set(t.id, t)
  }
  const activeWatchers = (Array.isArray(watchers) ? watchers : []).filter(
    (w) => w && w.enabled !== false && w.folderPath && w.toasterId,
  )
  const watchersByDir = new Map()
  for (const w of activeWatchers) {
    const key = normalizeSlashPath(w.folderPath)
    if (!key) continue
    if (!watchersByDir.has(key)) watchersByDir.set(key, [])
    watchersByDir.get(key).push(w)
  }

  // Rule 1 & 2: forbid same-dir output on multi-watcher folders or self-loops.
  const edges = new Map() // normalizedDir -> Array<{ toDir, toasterId, toasterName }>
  for (const [dirKey, list] of watchersByDir.entries()) {
    for (const w of list) {
      const toaster = toasterById.get(w.toasterId)
      if (!toaster) continue
      const outMode = w.outputMode || toaster.outputMode || 'tray'
      if (outMode === 'same-dir') {
        if (list.length > 1) {
          return {
            ok: false,
            code: 'MULTI_WATCHER_SAME_DIR',
            reason: `文件夹已绑定多台面包机，禁止「${toaster.name}」使用原地产出以防无限循环`,
          }
        }
        return {
          ok: false,
          code: 'SELF_WATCH_SAME_DIR',
          reason: `自动监听文件夹不允许「${toaster.name}」使用原地产出，请改选独立输出目录`,
        }
      }
      if (outMode === 'store') {
        const rawStoreDir = w.storeDir || toaster.storeDir || ''
        if (!rawStoreDir) continue
        const resolvedOut = resolveToasterPath(rawStoreDir, {
          sourceDir: w.folderPath,
          watchFolderPath: w.folderPath,
          workspacePath: w.workspacePath || path.dirname(w.folderPath),
          fallbackDir: w.folderPath,
        })
        const outKey = normalizeSlashPath(resolvedOut)
        if (!outKey) continue
        if (outKey === dirKey) {
          return {
            ok: false,
            code: 'SELF_LOOP',
            reason: `「${toaster.name}」的监听目录与自动输出目录相同，会触发死循环`,
            cycle: [w.folderPath, toaster.name, resolvedOut],
          }
        }
        if (!edges.has(dirKey)) edges.set(dirKey, [])
        edges.get(dirKey).push({ toDir: outKey, toasterId: toaster.id, toasterName: toaster.name })
      }
    }
  }

  // Rule 3: DFS cycle detection over folder nodes.
  const WHITE = 0
  const GRAY = 1
  const BLACK = 2
  const color = new Map()
  const stackNodes = []
  const stackLabels = []

  function dfs(node) {
    color.set(node, GRAY)
    stackNodes.push(node)
    for (const edge of edges.get(node) || []) {
      const next = edge.toDir
      const state = color.get(next) || WHITE
      if (state === GRAY) {
        const idx = stackNodes.indexOf(next)
        const cyclePath = []
        for (let i = idx; i < stackNodes.length; i += 1) {
          cyclePath.push(stackNodes[i])
          if (i < stackLabels.length) cyclePath.push(stackLabels[i])
        }
        cyclePath.push(edge.toasterName, next)
        return {
          ok: false,
          code: 'PIPELINE_CYCLE',
          reason: `检测到自动串联环路：${cyclePath.join(' → ')}`,
          cycle: cyclePath,
        }
      }
      if (state === WHITE) {
        stackLabels.push(edge.toasterName)
        const res = dfs(next)
        stackLabels.pop()
        if (!res.ok) return res
      }
    }
    stackNodes.pop()
    color.set(node, BLACK)
    return { ok: true }
  }

  for (const node of edges.keys()) {
    if ((color.get(node) || WHITE) === WHITE) {
      const res = dfs(node)
      if (!res.ok) return res
    }
  }
  return { ok: true }
}

/**
 * Validate all active `watchRoutes[]` across unified toasters against all three
 * anti-loop guardrails: same-dir prohibition, self-loop prohibition, and DAG cycles.
 */
export function validateUnifiedPipelineDag(toasters) {
  const list = Array.isArray(toasters) ? toasters.filter((t) => t && typeof t === 'object' && !t.archived) : []
  const watchers = []
  for (const toaster of list) {
    for (const route of Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []) {
      if (!route || !route.folderPath || route.enabled === false || route.tripped === true || route.hidden === true) {
        continue
      }
      const effOut = effectiveRouteOutputDir(toaster, route)
      const isSameDir = route.outputMode === 'same-dir'
      watchers.push({
        toasterId: toaster.id,
        folderPath: route.folderPath,
        workspacePath: route.workspacePath || path.dirname(route.folderPath),
        outputMode: isSameDir ? 'same-dir' : effOut ? 'store' : 'tray',
        storeDir: effOut,
        enabled: true,
      })
    }
  }
  return validatePipelineDag(list, watchers)
}

/**
 * Validate whether manually dropping files or watched folders onto `toaster`
 * could write outputs back into an actively watched folder and form a loop.
 *
 * Catches:
 * 1. Dropping a watched folder (or files inside it) onto a toaster whose effective
 *    output directory (`outputDir`, including `{{source_dir}}` / `{{parent_dir}}` +
 *    preserved `folderName`) resolves back into that watched folder or into a
 *    watched folder that leads back to it through active `watchRoutes[]`.
 * 2. Any manual drop onto a toaster whose resolved output directory is
 *    actively watched by that same toaster (self-echo loop).
 */
export function validateManualDropLoop({
  toaster,
  toasters,
  rawPaths = [],
  items = [],
  folderGroups = [],
  workspacePath = '',
  fallbackDir = '',
} = {}) {
  if (!toaster || typeof toaster !== 'object') return { ok: true }
  const effCardOut = effectiveRouteOutputDir(toaster)
  const isSameDir = toaster.outputMode === 'same-dir' || effCardOut.toLowerCase() === '{{source_dir}}'
  if (!isSameDir && !effCardOut) return { ok: true }

  const allToasters = Array.isArray(toasters) ? toasters.filter((t) => t && !t.archived) : []
  const watchedByDir = new Map() // dirKey -> Array<{ toaster, route }>
  const selfWatchedDirs = new Set()
  const edges = new Map() // fromDirKey -> Set<toDirKey>

  for (const t of allToasters) {
    for (const route of Array.isArray(t.watchRoutes) ? t.watchRoutes : []) {
      if (!route || route.hidden || route.tripped || route.enabled === false || !route.folderPath) continue
      const dirKey = normalizeSlashPath(route.folderKey || route.folderPath)
      if (!dirKey) continue
      if (!watchedByDir.has(dirKey)) watchedByDir.set(dirKey, [])
      watchedByDir.get(dirKey).push({ toaster: t, route })
      if (t.id === toaster.id) selfWatchedDirs.add(dirKey)
      const routeOut = effectiveRouteOutputDir(t, route)
      if (routeOut) {
        const resolved = resolveToasterPath(routeOut, {
          sourceDir: route.folderPath,
          watchFolderPath: route.folderPath,
          workspacePath: route.workspacePath || path.dirname(route.folderPath),
          fallbackDir: route.folderPath,
        })
        const toKey = normalizeSlashPath(resolved)
        if (toKey) {
          if (!edges.has(dirKey)) edges.set(dirKey, new Set())
          edges.get(dirKey).add(toKey)
        }
      }
    }
  }

  if (watchedByDir.size === 0) return { ok: true }

  function canReach(startKey, targetKey) {
    if (!startKey || !targetKey) return false
    if (startKey === targetKey) return true
    const visited = new Set([startKey])
    const queue = [startKey]
    while (queue.length > 0) {
      const cur = queue.shift()
      const nextSet = edges.get(cur)
      if (!nextSet) continue
      for (const nxt of nextSet) {
        if (nxt === targetKey) return true
        if (!visited.has(nxt)) {
          visited.add(nxt)
          queue.push(nxt)
        }
      }
    }
    return false
  }

  // Collect watched source folders from dropped rawPaths, folderGroups, and expanded items.
  const sourceWatchedDirs = new Map() // dirKey -> display folderName
  const noteSourceDir = (dirPath) => {
    const k = normalizeSlashPath(dirPath)
    if (k && watchedByDir.has(k) && !sourceWatchedDirs.has(k)) {
      sourceWatchedDirs.set(k, path.basename(String(dirPath || '')) || dirPath)
    }
  }
  for (const rawP of Array.isArray(rawPaths) ? rawPaths : []) {
    if (!rawP) continue
    noteSourceDir(rawP)
    noteSourceDir(path.dirname(rawP))
  }
  for (const g of Array.isArray(folderGroups) ? folderGroups : []) {
    if (g && g.folderPath) noteSourceDir(g.folderPath)
  }
  for (const it of Array.isArray(items) ? items : []) {
    if (!it) continue
    if (it.folderPath) noteSourceDir(it.folderPath)
    if (it.path) noteSourceDir(path.dirname(it.path))
  }

  const rawStore = effCardOut
  const candidateSources = []
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || !it.path) continue
    candidateSources.push({
      sourceDir: path.dirname(it.path),
      folderName: it.folderName || null,
    })
  }
  if (candidateSources.length === 0) {
    for (const g of Array.isArray(folderGroups) ? folderGroups : []) {
      if (g && g.folderPath) {
        candidateSources.push({ sourceDir: g.folderPath, folderName: g.folderName || path.basename(g.folderPath) })
      }
    }
  }
  if (candidateSources.length === 0) {
    for (const rawP of Array.isArray(rawPaths) ? rawPaths : []) {
      if (rawP) candidateSources.push({ sourceDir: rawP, folderName: null })
    }
  }

  for (const cand of candidateSources) {
    const destKeys = []
    if (isSameDir) {
      const k = normalizeSlashPath(cand.sourceDir)
      if (k) destKeys.push({ key: k, raw: cand.sourceDir })
    } else {
      const rootDir = resolveToasterPath(rawStore, {
        sourceDir: cand.sourceDir,
        workspacePath,
        fallbackDir,
      })
      const rootKey = normalizeSlashPath(rootDir)
      if (rootKey) destKeys.push({ key: rootKey, raw: rootDir })
      if (cand.folderName) {
        const groupedDir = path.join(rootDir, sanitizeFilename(cand.folderName, 'folder'))
        const groupedKey = normalizeSlashPath(groupedDir)
        if (groupedKey && groupedKey !== rootKey) destKeys.push({ key: groupedKey, raw: groupedDir })
      }
    }

    for (const dest of destKeys) {
      if (selfWatchedDirs.has(dest.key)) {
        return {
          ok: false,
          code: 'MANUAL_DROP_SELF_WATCH_TARGET',
          error: `存在循环风险：「${toaster.name}」的产出目录「${path.basename(dest.raw) || dest.raw}」正被该面包机自身监听，请更换独立产出目录`,
        }
      }
      for (const [srcKey, srcLabel] of sourceWatchedDirs.entries()) {
        if (dest.key === srcKey || canReach(dest.key, srcKey)) {
          return {
            ok: false,
            code: 'MANUAL_DROP_WATCH_LOOP',
            error: `存在循环风险：拖入的监听文件夹「${srcLabel}」经「${toaster.name}」处理后会回写到受监听目录「${path.basename(dest.raw) || dest.raw}」，请更换非监听输出目录`,
          }
        }
      }
    }
  }

  return { ok: true }
}

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true })
}

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EAGAIN'])

function waitFsRetry(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function readJsonSafe(filePath, fallback) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const raw = await fsp.readFile(filePath, 'utf8')
      try {
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' ? parsed : fallback
      } catch (parseErr) {
        if (raw && raw.trim()) {
          await fsp.copyFile(filePath, `${filePath}.corrupt-${Date.now()}`).catch(() => {})
        }
        return fallback
      }
    } catch (error) {
      if (error && error.code === 'ENOENT') return fallback
      if (error && TRANSIENT_FS_CODES.has(error.code) && attempt < 2) {
        await waitFsRetry(25 * (attempt + 1))
        continue
      }
      return fallback
    }
  }
  return fallback
}

async function writeJsonAtomic(filePath, data) {
  await ensureDir(path.dirname(filePath))
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`
  try {
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
    const delays = [25, 50, 100, 150]
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fsp.rename(tmp, filePath)
        return
      } catch (error) {
        if (error && TRANSIENT_FS_CODES.has(error.code) && attempt < delays.length) {
          await waitFsRetry(delays[attempt])
          continue
        }
        throw error
      }
    }
  } catch (error) {
    await fsp.unlink(tmp).catch(() => {})
    throw error
  }
}

async function readCodeEntryDigest(codeEntryPath) {
  if (!codeEntryPath) return ''
  try {
    const st = await fsp.stat(codeEntryPath)
    if (!st || !st.isFile()) return ''
    const buf = await fsp.readFile(codeEntryPath)
    return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24)
  } catch {
    return ''
  }
}

function createSerialQueue() {
  let chain = Promise.resolve()
  return function enqueue(fn) {
    const run = chain.then(fn, fn)
    chain = run.catch(() => {})
    return run
  }
}

export function sanitizeRailPrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const cols = Number(src.columns)
  const columns = Number.isFinite(cols) ? Math.max(1, Math.min(3, Math.floor(cols))) : 1
  const split = Number(src.splitRatio)
  const splitRatio = Number.isFinite(split) ? Math.max(0.25, Math.min(0.85, split)) : 0.62
  const side = src.side === 'left' ? 'left' : 'right'
  return {
    columns,
    side,
    collapsed: Boolean(src.collapsed),
    splitRatio,
    soundMuted: Boolean(src.soundMuted),
  }
}

const legacyMigrator = createLegacyToasterMigrator({
  allocateManagedOutputDir,
  normalizeSlashPath,
  normalizeWorkspaceKey,
  resolveUniquePath,
  sanitizeFilename,
  sanitizeRailPrefs,
  sanitizeScheduleState,
  sanitizeToaster,
  sanitizeWatchRoute,
  readJsonSafe,
})

export const migrateStoreToV4 = legacyMigrator.migrateStoreToV4

export function partitionPinnedDockItems(items) {
  const pinned = []
  const unpinned = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue
    if (item.pinned) pinned.push(item)
    else unpinned.push(item)
  }
  return pinned.concat(unpinned)
}

export function createToasterStore(options = {}) {
  const dataDir = options && options.dataDir ? String(options.dataDir) : ''
  if (!dataDir) throw new Error('createToasterStore: dataDir 不能为空')
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const onLog = typeof options.onLog === 'function' ? options.onLog : () => {}

  const baseDir = path.resolve(dataDir, 'toaster')
  const toastersRoot = path.join(baseDir, TOASTERS_DIRNAME)
  const stagingRoot = path.join(baseDir, 'staging')
  const testRunsRoot = path.join(baseDir, 'test-runs')
  const runsRoot = toasterRunsDir(dataDir)
  const runtimeStateFile = path.join(baseDir, 'runtime-state.json')
  const placementsFile = path.join(baseDir, 'placements.json')
  const dockFile = path.join(baseDir, 'dock.json')
  const ledgerFile = path.join(baseDir, 'ledger.json')
  const batchesFile = path.join(baseDir, 'batches.json')

  // Instance-local map of toasterId -> directory name under `toastersRoot`
  // so hand-authored arbitrary directories are preserved on save and rename never moves folders.
  const dirById = new Map()
  const enqueueConfig = createSerialQueue()
  const enqueueRuntime = createSerialQueue()
  const enqueuePlacements = createSerialQueue()
  const enqueueDock = createSerialQueue()
  const enqueueLedger = createSerialQueue()
  const enqueueBatches = createSerialQueue()

  function stagingOutDir(batchId, jobId) {
    return path.join(stagingRoot, String(batchId), String(jobId), 'out')
  }

  function testRunOutDir(runId) {
    return path.join(testRunsRoot, String(runId), 'out')
  }

  function testRunDir(runId) {
    return path.join(testRunsRoot, String(runId))
  }

  function jobRunDir(jobId) {
    return path.join(runsRoot, String(jobId))
  }

  function internalRunDir(jobId, opts = {}) {
    return opts && opts.isTestRun
      ? internalTempRunDir(dataDir, String(jobId))
      : internalToasterRunDir(dataDir, String(jobId))
  }

  function resolveDirNameForId(toasterId) {
    const id = String(toasterId || '').trim()
    if (dirById.has(id)) return dirById.get(id)
    const base = safeCardDirName(id)
    const usedDirs = new Set(Array.from(dirById.values()).map((d) => d.toLowerCase()))
    let candidate = base
    let seq = 2
    while (usedDirs.has(candidate.toLowerCase()) && seq < 500) {
      candidate = `${base}-${seq}`
      seq += 1
    }
    return candidate
  }

  function configPathFor(toasterId) {
    const dirName = resolveDirNameForId(toasterId)
    return path.join(toastersRoot, dirName, TOASTER_CONFIG_FILENAME)
  }

  async function hydrateCard({
    raw,
    dirName,
    cardDir,
    configPath,
    placementCard,
    fallbackOrder,
    runtimeCard,
    ts,
    existingDirs,
  }) {
    const layout = placementCard
      ? sanitizePlacementCard(placementCard, fallbackOrder)
      : {
          order: fallbackOrder,
          railPinned: true,
          topbarPinned: false,
          archived: false,
        }
    const rt = runtimeCard && typeof runtimeCard === 'object' ? runtimeCard : null
    const rtRoutes = rt && rt.routes && typeof rt.routes === 'object' ? rt.routes : {}
    const mergedRoutes = (Array.isArray(raw.watchRoutes) ? raw.watchRoutes : [])
      .map((r) => {
        if (!r || typeof r !== 'object') return null
        const rRuntime = r.id && rtRoutes[r.id] ? rtRoutes[r.id] : null
        const combinedRoute = rRuntime
          ? Object.assign({}, r, {
              baselineAt: rRuntime.baselineAt,
              baselineFiles: rRuntime.baselineFiles,
              lastScanAt: rRuntime.lastScanAt,
              lastTriggeredAt: rRuntime.lastTriggeredAt,
              tripped: rRuntime.tripped,
              pausedReason: rRuntime.pausedReason,
            })
          : r
        return sanitizeWatchRoute(combinedRoute, { now: ts })
      })
      .filter(Boolean)

    const codeCfg = sanitizeCodeConfig(raw.code)
    const codeEntryPath = resolveCardCodeEntryPath(cardDir, codeCfg.entry)
    const codeEntryHash = await readCodeEntryDigest(codeEntryPath)

    const clean = sanitizeToaster(
      Object.assign({}, raw, {
        id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : dirName,
        order: layout.order,
        railPinned: layout.railPinned,
        pinned: layout.railPinned,
        topbarPinned: layout.topbarPinned,
        archived: layout.archived,
        scheduleState: rt ? rt.scheduleState : raw.scheduleState,
        lastActivityAt: rt ? rt.lastActivityAt : raw.lastActivityAt,
        dismissedTopbarAt: rt ? rt.dismissedTopbarAt : raw.dismissedTopbarAt,
        watchRoutes: mergedRoutes,
      }),
      {
        now: ts,
        dataDir,
        existingDirs,
        configDir: cardDir,
        configPath,
        codeEntryPath,
        codeEntryHash,
      },
    )
    return clean
  }

  async function saveToasterConfigUnlocked(toaster, existingDirs = []) {
    const ts = now()
    const baseClean = sanitizeToaster(toaster, { now: ts, dataDir, existingDirs })
    const dirName = resolveDirNameForId(baseClean.id)
    const cardDir = path.join(toastersRoot, dirName)
    const configPath = path.join(cardDir, TOASTER_CONFIG_FILENAME)
    const codeEntryPath = resolveCardCodeEntryPath(cardDir, baseClean.code.entry)
    const codeEntryHash = await readCodeEntryDigest(codeEntryPath)
    const clean = sanitizeToaster(baseClean, {
      fallback: baseClean,
      now: ts,
      dataDir,
      configDir: cardDir,
      configPath,
      codeEntryPath,
      codeEntryHash,
    })
    await writeJsonAtomic(configPath, extractDeclarativeToaster(clean))
    dirById.set(clean.id, dirName)
    return clean
  }

  function saveToasterConfig(toaster) {
    return enqueueConfig(() => saveToasterConfigUnlocked(toaster))
  }

  function deleteToasterConfig(toasterId) {
    const id = String(toasterId || '').trim()
    return enqueueConfig(async () => {
      if (!id) return false
      const dirName = dirById.has(id) ? dirById.get(id) : safeCardDirName(id)
      const cardDir = path.join(toastersRoot, dirName)
      const configPath = path.join(cardDir, TOASTER_CONFIG_FILENAME)
      let deleted = false
      try {
        await fsp.unlink(configPath)
        deleted = true
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error
      }
      // Remove card directory ONLY if it is now empty (never deletes user custom scripts inside!).
      await fsp.rmdir(cardDir).catch(() => {})
      dirById.delete(id)
      return deleted
    })
  }

  async function readRuntimeState() {
    const raw = await readJsonSafe(runtimeStateFile, {})
    return sanitizeRuntimeState(raw, { now: now() })
  }

  function writeRuntimeState(data) {
    const snap = sanitizeRuntimeState(data, { now: now() })
    snap.updatedAt = now()
    return enqueueRuntime(async () => {
      await writeJsonAtomic(runtimeStateFile, snap)
      return snap
    })
  }

  async function readPlacements() {
    const raw = await readJsonSafe(placementsFile, {})
    const byWorkspace = {}
    if (raw.byWorkspace && typeof raw.byWorkspace === 'object') {
      for (const [k, v] of Object.entries(raw.byWorkspace)) {
        const key = normalizeWorkspaceKey(k)
        if (!key || !Array.isArray(v)) continue
        byWorkspace[key] = Array.from(new Set(v.map((id) => String(id || '').trim()).filter(Boolean)))
      }
    }
    const cards = {}
    if (raw.cards && typeof raw.cards === 'object') {
      let fallbackIdx = 0
      for (const [tid, cardLayout] of Object.entries(raw.cards)) {
        const id = String(tid || '').trim()
        if (!id || !cardLayout || typeof cardLayout !== 'object') continue
        cards[id] = sanitizePlacementCard(cardLayout, fallbackIdx)
        fallbackIdx += 1
      }
    }
    const railPrefs = sanitizeRailPrefs(raw.railPrefs)
    return { byWorkspace, railPrefs, cards, seeded: Boolean(raw.seeded) }
  }

  function writePlacements(data) {
    const cards = {}
    if (data && data.cards && typeof data.cards === 'object') {
      let fallbackIdx = 0
      for (const [tid, cardLayout] of Object.entries(data.cards)) {
        const id = String(tid || '').trim()
        if (!id || !cardLayout || typeof cardLayout !== 'object') continue
        cards[id] = sanitizePlacementCard(cardLayout, fallbackIdx)
        fallbackIdx += 1
      }
    }
    const payload = {
      version: 2,
      updatedAt: now(),
      seeded: Boolean((data && data.seeded) || Object.keys(cards).length > 0),
      byWorkspace: data && data.byWorkspace && typeof data.byWorkspace === 'object' ? data.byWorkspace : {},
      railPrefs: sanitizeRailPrefs(data && data.railPrefs),
      cards,
    }
    return enqueuePlacements(async () => {
      await writeJsonAtomic(placementsFile, payload)
      return payload
    })
  }

  /**
   * Unified per-card directory traversal loader (`<DATA_DIR>/toaster/toasters/<cardDir>/toaster.json`):
   * - Traverses subdirectories in deterministic name order, isolating malformed JSON & duplicate IDs.
   * - Merges UI layout from `placements.json.cards` (hand-authored cards default to `railPinned: true`)
   *   and volatile watch/schedule state from `runtime-state.json`.
   * - If `toasters/` contains zero `toaster.json` files:
   *   - Auto-migrates legacy v1/v2/v3/v4 monolithic files into per-card files + `runtime-state.json`
   *     + `placements.json`, then deletes the legacy files once all new files are safely written.
   *   - On fresh install, seeds `DEFAULT_PAPER_TOASTER` as `toasters/preset-paper-summary/toaster.json`.
   */
  async function loadToasters({
    placements: placementsData = null,
    runtimeState: runtimeData = null,
    batches: batchesData = null,
    allowSeed = true,
    allowLegacyMigration = true,
    validate = null,
  } = {}) {
    const ts = now()
    const currentPlacements = placementsData || (await readPlacements())
    const currentRuntime = runtimeData ? sanitizeRuntimeState(runtimeData, { now: ts }) : await readRuntimeState()
    const warnings = []

    let dirents = []
    try {
      dirents = await fsp.readdir(toastersRoot, { withFileTypes: true })
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }

    const subdirs = dirents
      .filter((d) => d && d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b, 'en'))

    const candidates = []
    for (const dirName of subdirs) {
      const cardDir = path.join(toastersRoot, dirName)
      const configPath = path.join(cardDir, TOASTER_CONFIG_FILENAME)
      try {
        const st = await fsp.stat(configPath)
        if (st && st.isFile()) {
          candidates.push({ dirName, cardDir, configPath })
        }
      } catch {
        /* skip folders without toaster.json */
      }
    }

    if (candidates.length > 0 || (!allowLegacyMigration && !allowSeed)) {
      const nextDirById = new Map()
      const seenIds = new Map()
      const existingDirs = []
      const hydrated = []
      const placedCards =
        currentPlacements && currentPlacements.cards && typeof currentPlacements.cards === 'object'
          ? currentPlacements.cards
          : {}
      const rtMap =
        currentRuntime && currentRuntime.toasters && typeof currentRuntime.toasters === 'object'
          ? currentRuntime.toasters
          : {}

      let maxOrder = -1
      for (const rec of Object.values(placedCards)) {
        if (rec && Number.isFinite(Number(rec.order)) && Number(rec.order) > maxOrder) {
          maxOrder = Math.floor(Number(rec.order))
        }
      }

      for (const entry of candidates) {
        let parsed = null
        try {
          const text = await fsp.readFile(entry.configPath, 'utf8')
          const obj = JSON.parse(text)
          if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
            throw new Error('toaster.json root must be an object')
          }
          parsed = obj
        } catch (error) {
          const message = String((error && error.message) || error).slice(0, 160)
          warnings.push({
            code: 'INVALID_CONFIG',
            dirName: entry.dirName,
            configPath: entry.configPath,
            message,
          })
          onLog({
            event: 'toaster-config-invalid',
            dirName: entry.dirName,
            configPath: entry.configPath,
            message,
          })
          continue
        }

        const candidateId =
          typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim().slice(0, 64) : entry.dirName
        if (seenIds.has(candidateId)) {
          const keptDirName = seenIds.get(candidateId)
          warnings.push({
            code: 'DUPLICATE_ID',
            id: candidateId,
            dirName: entry.dirName,
            keptDirName,
            configPath: entry.configPath,
            message: `重复的面包机 ID「${candidateId}」，已保留目录「${keptDirName}」并跳过「${entry.dirName}」`,
          })
          onLog({
            event: 'toaster-config-duplicate-id',
            id: candidateId,
            dirName: entry.dirName,
            keptDirName,
          })
          continue
        }
        seenIds.set(candidateId, entry.dirName)
        nextDirById.set(candidateId, entry.dirName)

        const hasPlacement = Object.prototype.hasOwnProperty.call(placedCards, candidateId)
        const fallbackOrder = hasPlacement ? placedCards[candidateId].order : ++maxOrder
        const card = await hydrateCard({
          raw: parsed,
          dirName: entry.dirName,
          cardDir: entry.cardDir,
          configPath: entry.configPath,
          placementCard: hasPlacement ? placedCards[candidateId] : null,
          fallbackOrder,
          runtimeCard: rtMap[candidateId] || null,
          ts,
          existingDirs,
        })
        if (card.outputDir && !PATH_PLACEHOLDER_RE.test(card.outputDir)) existingDirs.push(card.outputDir)
        hydrated.push({ card, dirName: entry.dirName })
      }

      hydrated.sort((a, b) => a.card.order - b.card.order || a.dirName.localeCompare(b.dirName, 'en'))
      const orderedCards = hydrated.map((item, idx) => Object.assign(item.card, { order: idx }))

      if (typeof validate === 'function') {
        const validation = validate(orderedCards)
        if (validation && validation.ok === false) {
          return {
            ok: false,
            validation,
            warnings,
          }
        }
      }

      dirById.clear()
      for (const [id, dirName] of nextDirById.entries()) {
        dirById.set(id, dirName)
      }

      return {
        ok: true,
        toasters: orderedCards,
        placements: currentPlacements,
        runtimeState: currentRuntime,
        warnings,
        placementsMutated: false,
        runtimeStateMutated: false,
        migratedFromV2: false,
        migratedFromV3: false,
        migratedFromV4: false,
        movedCount: 0,
        migratedBatches: null,
      }
    }

    // Cold path: no per-card config files exist yet -> try one-shot lossless legacy migration first.
    if (allowLegacyMigration) {
      const migRes = await legacyMigrator.migrateLegacyFilesToPerCard({
        dataDir,
        baseDir,
        placementsData: currentPlacements,
        batchesData,
        readBatches,
        now: ts,
        persistSplit: async ({ items, placements: migPlacements, batches: migBatches, movedCount }) => {
          dirById.clear()
          const written = []
          const seenDirs = []
          for (let idx = 0; idx < items.length; idx += 1) {
            const item = Object.assign({}, items[idx], { order: idx })
            const saved = await enqueueConfig(() => saveToasterConfigUnlocked(item, seenDirs))
            if (saved.outputDir && !PATH_PLACEHOLDER_RE.test(saved.outputDir)) seenDirs.push(saved.outputDir)
            written.push(saved)
          }
          const nextRuntime = await writeRuntimeState(extractRuntimeStateFromToasters(written, { now: ts }))
          const nextPlacementsPayload = Object.assign({}, migPlacements, {
            cards: extractPlacementCardsFromToasters(written),
          })
          const nextPlacements = await writePlacements(nextPlacementsPayload)
          if (movedCount > 0 && migBatches) {
            await writeBatches(migBatches)
          }
          return { toasters: written, placements: nextPlacements, runtimeState: nextRuntime }
        },
      })

      if (migRes && migRes.migrated) {
        return {
          ok: true,
          toasters: migRes.toasters,
          placements: migRes.placements,
          runtimeState: migRes.runtimeState,
          warnings,
          placementsMutated: true,
          runtimeStateMutated: true,
          migratedFromV2: Boolean(migRes.migratedFromV2),
          migratedFromV3: Boolean(migRes.migratedFromV3),
          migratedFromV4: Boolean(migRes.migratedFromV4),
          movedCount: Number(migRes.movedCount) || 0,
          migratedBatches: migRes.migratedBatches || null,
        }
      }
    }

    // Fresh install: seed the built-in editable Paper Summarizer card as a single formatted file.
    dirById.clear()
    if (!allowSeed || (currentPlacements && currentPlacements.seeded)) {
      return {
        ok: true,
        toasters: [],
        placements: currentPlacements,
        runtimeState: currentRuntime,
        warnings,
        placementsMutated: false,
        runtimeStateMutated: false,
        migratedFromV2: false,
        migratedFromV3: false,
        migratedFromV4: false,
        movedCount: 0,
        migratedBatches: null,
      }
    }
    const seedInput = Object.assign({}, DEFAULT_PAPER_TOASTER, {
      outputDir: allocateManagedOutputDir(dataDir, DEFAULT_PAPER_TOASTER.name, []),
      managedOutputDir: true,
      railPinned: true,
      pinned: true,
      topbarPinned: false,
      archived: false,
      order: 0,
      watchRoutes: [],
      createdAt: ts,
      updatedAt: ts,
    })
    const seededCard = await saveToasterConfig(seedInput)
    const seededPlacements = await writePlacements(
      Object.assign({}, currentPlacements, {
        seeded: true,
        cards: extractPlacementCardsFromToasters([seededCard]),
      }),
    )
    const seededRuntime = await writeRuntimeState(extractRuntimeStateFromToasters([seededCard], { now: ts }))
    return {
      ok: true,
      toasters: [seededCard],
      placements: seededPlacements,
      runtimeState: seededRuntime,
      warnings,
      placementsMutated: true,
      runtimeStateMutated: true,
      migratedFromV2: false,
      migratedFromV3: false,
      migratedFromV4: false,
      movedCount: 0,
      migratedBatches: null,
    }
  }

  function normalizeDockItem(raw, options = {}) {
    if (!raw || typeof raw !== 'object' || !raw.path) return null
    const filePath = String(raw.path).trim()
    if (!filePath) return null
    const item = {
      id:
        typeof raw.id === 'string' && raw.id.trim()
          ? raw.id.trim()
          : `dock-${sha1(normalizeSlashPath(filePath)).slice(0, 10)}`,
      path: filePath,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : path.basename(filePath) || filePath,
      dir: Boolean(raw.dir),
      pinnedAt: Number.isFinite(Number(raw.pinnedAt)) ? Number(raw.pinnedAt) : now(),
    }
    if (options.isHistory) {
      item.unpinnedAt =
        Number.isFinite(Number(raw.unpinnedAt)) && Number(raw.unpinnedAt) > 0
          ? Number(raw.unpinnedAt)
          : item.pinnedAt || now()
    } else {
      item.pinned = Boolean(raw.pinned)
      if (Number.isFinite(Number(raw.unpinnedAt)) && Number(raw.unpinnedAt) > 0) {
        item.unpinnedAt = Number(raw.unpinnedAt)
      }
    }
    return item
  }

  function dedupeDockList(items, excludeKeys = null) {
    const out = []
    const seen = new Set()
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || !item.path) continue
      const key = normalizeSlashPath(item.path)
      if (!key || seen.has(key)) continue
      if (excludeKeys && excludeKeys.has(key)) continue
      seen.add(key)
      out.push(item)
    }
    return out
  }

  async function readDock() {
    const raw = await readJsonSafe(dockFile, {})
    let migrated = false
    const mergedGlobal = Array.isArray(raw.global) ? raw.global.map((it) => normalizeDockItem(it)).filter(Boolean) : []
    if (raw.workspaces && typeof raw.workspaces === 'object') {
      const wsEntries = Object.entries(raw.workspaces)
      if (wsEntries.length > 0) migrated = true
      for (const [, v] of wsEntries) {
        if (!Array.isArray(v)) continue
        for (const entry of v) {
          const norm = normalizeDockItem(entry)
          if (norm) mergedGlobal.push(norm)
        }
      }
    }
    const globalList = partitionPinnedDockItems(dedupeDockList(mergedGlobal))
    const activeKeys = new Set(globalList.map((it) => normalizeSlashPath(it.path)).filter(Boolean))
    const rawHistory = Array.isArray(raw.history)
      ? raw.history.map((it) => normalizeDockItem(it, { isHistory: true })).filter(Boolean)
      : []
    const historyList = dedupeDockList(rawHistory, activeKeys)
      .sort((a, b) => (Number(b.unpinnedAt) || 0) - (Number(a.unpinnedAt) || 0))
      .slice(0, MAX_DOCK_HISTORY)
    return { global: globalList, history: historyList, workspaces: {}, migrated }
  }

  function writeDock(data) {
    const globalList = partitionPinnedDockItems(
      dedupeDockList(
        (Array.isArray(data && data.global) ? data.global : []).map((it) => normalizeDockItem(it)).filter(Boolean),
      ),
    )
    const activeKeys = new Set(globalList.map((it) => normalizeSlashPath(it.path)).filter(Boolean))
    const historyList = dedupeDockList(
      (Array.isArray(data && data.history) ? data.history : [])
        .map((it) => normalizeDockItem(it, { isHistory: true }))
        .filter(Boolean),
      activeKeys,
    ).slice(0, MAX_DOCK_HISTORY)
    const payload = {
      version: 2,
      updatedAt: now(),
      global: globalList,
      history: historyList,
      workspaces: {},
    }
    return enqueueDock(async () => {
      await writeJsonAtomic(dockFile, payload)
      return payload
    })
  }

  async function readLedger() {
    const raw = await readJsonSafe(ledgerFile, {})
    const entries = Array.isArray(raw.entries)
      ? raw.entries.filter((e) => e && typeof e === 'object' && e.toasterId && e.fingerprint)
      : []
    return { entries }
  }

  function writeLedger(ledger) {
    const list = (Array.isArray(ledger && ledger.entries) ? ledger.entries : []).slice(-MAX_LEDGER_ENTRIES)
    const payload = { version: 1, updatedAt: now(), entries: list }
    return enqueueLedger(async () => {
      await writeJsonAtomic(ledgerFile, payload)
      return payload
    })
  }

  function sanitizePromotedSessions(raw) {
    const out = {}
    if (!raw || typeof raw !== 'object') return out
    for (const [sid, val] of Object.entries(raw)) {
      const id = String(sid || '').trim()
      if (!id || !val || typeof val !== 'object') continue
      const wsPath = typeof val.workspacePath === 'string' ? val.workspacePath.trim() : ''
      if (!wsPath) continue
      const targetSessionId =
        typeof val.targetSessionId === 'string' && val.targetSessionId.trim() ? val.targetSessionId.trim() : id
      out[id] = {
        originalSessionId: id,
        sessionId: targetSessionId,
        targetSessionId,
        workspacePath: wsPath,
        workspaceKey: normalizeWorkspaceKey(val.workspaceKey || wsPath),
        toasterId: typeof val.toasterId === 'string' ? val.toasterId.trim() : '',
        title: typeof val.title === 'string' ? val.title.trim().slice(0, 120) : '',
        promotedAt: Number.isFinite(Number(val.promotedAt)) ? Number(val.promotedAt) : now(),
      }
    }
    return out
  }

  async function readBatches() {
    const raw = await readJsonSafe(batchesFile, {})
    const batches = Array.isArray(raw.batches) ? raw.batches.filter((b) => b && typeof b === 'object' && b.id) : []
    const notifications = Array.isArray(raw.notifications)
      ? raw.notifications.filter((n) => n && typeof n === 'object' && n.id).slice(-MAX_NOTIFICATIONS)
      : []
    const seenByToaster =
      raw.seenByToaster && typeof raw.seenByToaster === 'object' ? Object.assign({}, raw.seenByToaster) : {}
    const promotedSessions = sanitizePromotedSessions(raw.promotedSessions)
    const legacySessionsSweptAt =
      Number.isFinite(Number(raw.legacySessionsSweptAt)) && Number(raw.legacySessionsSweptAt) > 0
        ? Number(raw.legacySessionsSweptAt)
        : 0
    const legacySessionsSweepVersion =
      Number.isFinite(Number(raw.legacySessionsSweepVersion)) && Number(raw.legacySessionsSweepVersion) > 0
        ? Math.floor(Number(raw.legacySessionsSweepVersion))
        : 0
    return {
      batches: batches.slice(-MAX_STORED_BATCHES),
      notifications,
      seenByToaster,
      promotedSessions,
      legacySessionsSweptAt,
      legacySessionsSweepVersion,
    }
  }

  function retainBatchesForPersist(rawBatches) {
    const list = (Array.isArray(rawBatches) ? rawBatches : []).filter((b) => b && typeof b === 'object' && b.id)
    if (list.length <= MAX_STORED_BATCHES) return list
    const isActiveBatch = (b) =>
      Array.isArray(b.jobs) &&
      b.jobs.some((j) => j && (j.status === 'queued' || j.status === 'running' || j.status === 'pending'))
    const active = list.filter(isActiveBatch)
    const inactive = list.filter((b) => !isActiveBatch(b))
    const keepInactiveCount = Math.max(0, MAX_STORED_BATCHES - active.length)
    const keptInactive = keepInactiveCount > 0 ? inactive.slice(-keepInactiveCount) : []
    const keptSet = new Set(active.concat(keptInactive))
    return list.filter((b) => keptSet.has(b))
  }

  function writeBatches(data) {
    const payload = {
      version: 1,
      updatedAt: now(),
      batches: retainBatchesForPersist(data && data.batches),
      notifications: (Array.isArray(data && data.notifications) ? data.notifications : []).slice(-MAX_NOTIFICATIONS),
      seenByToaster: data && data.seenByToaster && typeof data.seenByToaster === 'object' ? data.seenByToaster : {},
      promotedSessions: sanitizePromotedSessions(data && data.promotedSessions),
      legacySessionsSweptAt:
        Number.isFinite(Number(data && data.legacySessionsSweptAt)) && Number(data && data.legacySessionsSweptAt) > 0
          ? Number(data.legacySessionsSweptAt)
          : 0,
      legacySessionsSweepVersion:
        Number.isFinite(Number(data && data.legacySessionsSweepVersion)) &&
        Number(data && data.legacySessionsSweepVersion) > 0
          ? Math.floor(Number(data && data.legacySessionsSweepVersion))
          : 0,
    }
    return enqueueBatches(async () => {
      await writeJsonAtomic(batchesFile, payload)
      return payload
    })
  }

  return {
    baseDir,
    toastersRoot,
    stagingRoot,
    testRunsRoot,
    runsRoot,
    stagingOutDir,
    testRunOutDir,
    testRunDir,
    jobRunDir,
    internalRunDir,
    configPathFor,
    loadToasters,
    saveToasterConfig,
    deleteToasterConfig,
    readRuntimeState,
    writeRuntimeState,
    readPlacements,
    writePlacements,
    readDock,
    writeDock,
    readLedger,
    writeLedger,
    readBatches,
    writeBatches,
  }
}

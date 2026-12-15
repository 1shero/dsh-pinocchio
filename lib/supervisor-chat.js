/**
 * Host-side M9.5-S2 AI Supervisor `💬 Chat` service:
 * - Isolated router session under hidden `<DATA_DIR>/supervisor-router`
 * - Reference chip context digestion (workspace / session / subagent / file)
 * - Layered long-term memory injection (`global.md` + `workspaces/<key>.md`)
 * - Immutable audit logging (`messages.jsonl`, `operations.jsonl`)
 * - Stale session scan & batch archive (`sessionArchive`)
 * - Previewed & safe file organization via `lib/core.js` + Undo stack
 * - Message withdrawal with `sessionFork` + atomic checkpoint rollback
 * - Explicit `mode === 'task'` Stage-3 deferred guard
 *
 * Zero module-level mutable state.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { copyTree, ensureDirectory, listTree, renameTree, validateSingleEntryName } from './core.js'
import { rawFsp } from './raw-fs.js'
import { resolveSummaryModelSpec, streamLlmText } from './card-summary.js'
import { readHostModelCatalog } from './host-compat.js'
import { isHiddenSupervisorPath, supervisorRouterDir } from './supervisor-store.js'
import { isAnySupervisorPath } from './internal-workspaces.js'
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings-schema.js'

export const SUPERVISOR_CTX_START = '<!--FM_SUPERVISOR_CTX_START-->'
export const SUPERVISOR_CTX_END = '<!--FM_SUPERVISOR_CTX_END-->'

export const DEFAULT_CHAT_TITLE_PROMPT = [
  '你是一个会话标题概括助手。请仅根据用户的第一条原始消息，提炼一个简短、准确、自然的会话标题。',
  '严格遵守以下要求：',
  '1. 使用与用户消息一致的语言，中文 4–16 字（英文不超过 6 个词）；',
  '2. 仅输出标题纯文本，不要任何寒暄、引号、书名号、序号、Markdown 符号或句尾标点；',
  '3. 只概括用户核心意图，忽略技术标记或路径噪声。',
].join('\n')

const MAX_DIGEST_USER_CHARS = 500
const MAX_DIGEST_ASSISTANT_CHARS = 800
const MAX_FILE_REF_BYTES = 4096
const MAX_MEMORY_PROMPT_CHARS = 4000
const CHAT_TITLE_MAX_CHARS = 24
const CHAT_TITLE_MAX_TOKENS = 48
const CHAT_TITLE_TIMEOUT_MS = 12000
const WINDOWS_ILLEGAL_NAME_RE = /[<>:"/\\|?*]/

const ORGANIZE_CATEGORY_RULES = Object.freeze([
  {
    category: 'docs',
    folder: 'docs',
    label: '文档',
    exts: new Set(['.md', '.txt', '.doc', '.docx', '.pdf', '.ppt', '.pptx', '.rtf', '.odt', '.odp']),
  },
  {
    category: 'images',
    folder: 'images',
    label: '图片',
    exts: new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif']),
  },
  {
    category: 'archives',
    folder: 'archives',
    label: '压缩包',
    exts: new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz']),
  },
  {
    category: 'data',
    folder: 'data',
    label: '数据表格',
    exts: new Set(['.csv', '.xlsx', '.xls', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.parquet']),
  },
])

const PROTECTED_ROOT_EXACT = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'npm-shrinkwrap.json',
  'makefile',
  'dockerfile',
  'cordis.patch.yml',
  'agents.md',
  'claude.md',
  'cargo.toml',
  'cargo.lock',
  'pyproject.toml',
  'requirements.txt',
  'go.mod',
  'go.sum',
])

const PROTECTED_ROOT_PREFIXES = [
  'readme',
  'changelog',
  'license',
  'licence',
  'contributing',
  'tsconfig',
  'jsconfig',
  'docker-compose',
  'index.',
  'build.',
]

function isProtectedRootFile(fileName) {
  const name = String(fileName || '').trim()
  if (!name || name.startsWith('.')) return true
  const lower = name.toLowerCase()
  if (PROTECTED_ROOT_EXACT.has(lower)) return true
  if (lower.includes('.config.')) return true
  for (const prefix of PROTECTED_ROOT_PREFIXES) {
    if (lower.startsWith(prefix)) return true
  }
  return false
}

function resolveDep(dep) {
  return typeof dep === 'function' ? dep() : dep || null
}

function clipText(value, maxChars) {
  const text = String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .trim()
  if (!text) return ''
  if (text.length <= maxChars) return text
  return text.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…'
}

function compactOneLine(value, maxChars) {
  const text = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return ''
  if (text.length <= maxChars) return text
  return text.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…'
}

/**
 * Clean a candidate supervisor Chat session title and reject any Host
 * auto-title polluted by injected `FM_SUPERVISOR_CTX` markers.
 */
export function sanitizeSessionTitle(raw, maxChars = CHAT_TITLE_MAX_CHARS) {
  let text = String(raw == null ? '' : raw)
    .replace(/\r\n?/g, '\n')
    .trim()
  if (!text) return ''
  const start = text.indexOf(SUPERVISOR_CTX_START)
  if (start >= 0) {
    const end = text.indexOf(SUPERVISOR_CTX_END, start + SUPERVISOR_CTX_START.length)
    if (end >= 0) {
      text = (text.slice(0, start) + ' ' + text.slice(end + SUPERVISOR_CTX_END.length)).trim()
    } else {
      // Truncated Host auto-title starting with or containing the opening marker.
      text = text.slice(0, start).trim()
    }
  }
  if (!text || text.includes('FM_SUPERVISOR_CTX') || text.startsWith('<!--')) return ''
  // Take first non-empty line, strip surrounding quotes/brackets and trailing punctuation.
  const firstLine =
    text
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) || ''
  const cleaned = firstLine
    .replace(/^(?:标题|会话标题|Title)\s*[:：]\s*/i, '')
    .replace(/^["'“”‘’「」《》`#\-\s]+/, '')
    .replace(/["'“”‘’「」《》`。.!！?？\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  return compactOneLine(cleaned, maxChars)
}

function eventOf(record) {
  if (!record || typeof record !== 'object') return null
  if (record.type === 'event' && record.event && typeof record.event === 'object') return record.event
  if (typeof record.type === 'string') return record
  return null
}

function textFromBlocks(blocks) {
  if (typeof blocks === 'string') return blocks.replace(/\r\n?/g, '\n').trim()
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text) parts.push(block.text)
  }
  return parts.join('\n').replace(/\r\n?/g, '\n').trim()
}

/**
 * Condense a session/subagent event stream into a concise multi-turn digest
 * (user prompts, tool call hints, and final assistant conclusions).
 */
export function extractSessionContextDigest(records, options = {}) {
  const maxTurns = Math.max(1, Math.floor(Number(options.maxTurns) || 6))
  const maxToolCalls = Math.max(1, Math.floor(Number(options.maxToolCalls) || 12))
  const maxChars = Math.max(400, Math.floor(Number(options.maxChars) || 6000))

  const turns = []
  let current = null
  const flush = () => {
    if (!current) return
    if (current.user || current.assistant || current.tools.length > 0) turns.push(current)
    current = null
  }

  for (const record of Array.isArray(records) ? records : []) {
    const event = eventOf(record)
    if (!event || typeof event.type !== 'string') continue
    const data = event.data && typeof event.data === 'object' ? event.data : null
    if (!data) continue

    if (event.type === 'user/message') {
      const sourceKind = data.source && typeof data.source === 'object' ? data.source.kind : null
      if (sourceKind && sourceKind !== 'user') continue
      const text = clipText(textFromBlocks(data.content), MAX_DIGEST_USER_CHARS)
      if (!text) continue
      flush()
      current = { user: text, tools: [], assistant: '' }
      continue
    }

    if (event.type === 'assistant/message') {
      const message = data.message && typeof data.message === 'object' ? data.message : null
      const content = message ? message.content : data.content
      if (!current) current = { user: '', tools: [], assistant: '' }
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block && block.type === 'tool-call' && block.name && current.tools.length < maxToolCalls) {
            const argHint = compactOneLine(
              typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments || ''),
              90,
            )
            current.tools.push(argHint ? `${block.name}(${argHint})` : String(block.name))
          }
        }
      }
      const text = clipText(textFromBlocks(content), MAX_DIGEST_ASSISTANT_CHARS)
      if (text) current.assistant = text
    }
  }
  flush()

  const recent = turns.slice(-maxTurns)
  const lines = []
  for (let i = 0; i < recent.length; i += 1) {
    const t = recent[i]
    const parts = []
    if (t.user) parts.push(`[第${i + 1}轮 用户] ${t.user}`)
    if (t.tools.length > 0) parts.push(`[调用工具] ${t.tools.join('; ')}`)
    if (t.assistant) parts.push(`[AI 结论] ${t.assistant}`)
    lines.push(parts.join('\n'))
  }
  return clipText(lines.join('\n\n'), maxChars)
}

/**
 * Wrap long-term memories and reference digests cleanly in HTML comment markers
 * so UI bubbles can strip them and render only `userText`.
 */
export function buildSupervisorPrompt({
  userText,
  refsContext = [],
  globalMemory = '',
  workspaceMemory = '',
  focusedWorkspace = null,
} = {}) {
  const cleanUser = String(userText == null ? '' : userText).trim()
  const blocks = []

  if (focusedWorkspace && (focusedWorkspace.title || focusedWorkspace.path)) {
    blocks.push(
      `当前焦点工作区：${focusedWorkspace.title || focusedWorkspace.path}` +
        (focusedWorkspace.path ? ` (${focusedWorkspace.path})` : ''),
    )
  }

  const gMem = clipText(globalMemory, MAX_MEMORY_PROMPT_CHARS)
  if (gMem) blocks.push(`【全局长期记忆】\n${gMem}`)

  const wMem = clipText(workspaceMemory, MAX_MEMORY_PROMPT_CHARS)
  if (wMem) blocks.push(`【当前工作区长期记忆】\n${wMem}`)

  const refs = Array.isArray(refsContext) ? refsContext.filter(Boolean) : []
  if (refs.length > 0) {
    const formatted = refs.map((ref, idx) => {
      const header = `[引用 ${idx + 1}: ${ref.kind || 'ref'}] ${ref.label || ref.id || ''}`
      return ref.digest ? `${header}\n${ref.digest}` : header
    })
    blocks.push(`【拖入/引用的上下文】\n${formatted.join('\n\n')}`)
  }

  if (blocks.length === 0) return cleanUser
  const ctxBlock = `${SUPERVISOR_CTX_START}\n${blocks.join('\n\n')}\n${SUPERVISOR_CTX_END}`
  if (!cleanUser) return ctxBlock
  // Always place user's raw input FIRST so Host auto-title and leading `/skill`
  // detection see clean user text rather than the injected context marker block.
  return `${cleanUser}\n\n${ctxBlock}`
}

/**
 * Identify stale completed ordinary sessions safe for confirmation-gated batch
 * archiving. Never selects running, pending, pinned, archived, blank, or
 * subagent sessions.
 */
export function selectStaleSessions(sessions, { now = Date.now(), staleDays = 7, workspaceId = null } = {}) {
  const days = Math.max(1, Math.min(365, Math.floor(Number(staleDays) || 7)))
  const cutoffMs = days * 86400000
  const filterWsId = typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null
  const out = []

  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s || typeof s !== 'object' || !s.sessionId) continue
    if (s.archived === true || s.pinned === true || s.running === true || s.blank === true) continue
    const pendingList = Array.isArray(s.pendingInput) ? s.pendingInput : []
    if (s.pending === true || pendingList.length > 0) continue
    if (s.isSubagent === true || s.origin === 'subagent' || (s.parentSessionId && !s.workspaceMember)) continue
    if (filterWsId && s.workspaceId !== filterWsId) continue
    const updatedAt = Number(s.updatedAt)
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) continue
    const ageMs = now - updatedAt
    if (ageMs < cutoffMs) continue
    out.push({
      sessionId: String(s.sessionId),
      title: String(s.title || s.sessionTitle || s.sessionId),
      workspaceId: s.workspaceId ? String(s.workspaceId) : null,
      workspaceTitle: s.workspaceTitle ? String(s.workspaceTitle) : '',
      workspacePath: s.workspacePath ? String(s.workspacePath) : '',
      updatedAt,
      inactiveDays: Math.floor(ageMs / 86400000),
      turnCount: Number.isFinite(Number(s.turnCount)) ? Number(s.turnCount) : null,
    })
  }

  out.sort((left, right) => left.updatedAt - right.updatedAt)
  return out
}

function isStrictDescendant(candidate, rootResolved) {
  if (!candidate || !rootResolved) return false
  if (/[\x00-\x1f\x7f]/.test(String(candidate))) return false
  const resolved = path.resolve(candidate)
  if (resolved.toLowerCase() === rootResolved.toLowerCase()) return false
  const rel = path.relative(rootResolved, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  for (const seg of segments) {
    const lower = seg.toLowerCase()
    if (lower === '.git' || lower === 'node_modules' || lower === '.' || lower === '..') return false
    if (WINDOWS_ILLEGAL_NAME_RE.test(seg)) return false
    try {
      validateSingleEntryName(seg, '整理路径')
    } catch {
      return false
    }
  }
  return true
}

/**
 * Strictly validate that a file-organization operation remains inside
 * `workspaceRoot`, never touches `.git` / `node_modules`, and uses safe names.
 */
export function validatePlanOperation(op, workspaceRoot) {
  if (!op || typeof op !== 'object') return { ok: false, error: '无效操作项' }
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return { ok: false, error: '缺少工作区根目录' }
  let root
  try {
    root = path.resolve(workspaceRoot)
  } catch {
    return { ok: false, error: '工作区根目录非法' }
  }

  const kind = String(op.kind || '')
  if (kind === 'mkdir') {
    if (typeof op.path !== 'string' || !op.path.trim()) return { ok: false, error: 'mkdir 缺少目标路径' }
    if (!isStrictDescendant(op.path, root)) return { ok: false, error: 'mkdir 目标越界或触及受保护目录' }
    const base = path.basename(path.resolve(op.path))
    if (!base || WINDOWS_ILLEGAL_NAME_RE.test(base)) return { ok: false, error: 'mkdir 目录名包含非法字符' }
    return { ok: true, kind: 'mkdir', path: path.resolve(op.path) }
  }

  if (kind === 'move') {
    if (typeof op.from !== 'string' || !op.from.trim() || typeof op.toDir !== 'string' || !op.toDir.trim()) {
      return { ok: false, error: 'move 缺少源路径或目标目录' }
    }
    const from = path.resolve(op.from)
    const toDir = path.resolve(op.toDir)
    if (!isStrictDescendant(from, root) || !isStrictDescendant(toDir, root)) {
      return { ok: false, error: 'move 路径越界或触及受保护目录' }
    }
    const to = path.join(toDir, path.basename(from))
    if (to.toLowerCase() === from.toLowerCase()) return { ok: false, error: '源路径与目标路径相同' }
    return { ok: true, kind: 'move', from, toDir, to }
  }

  if (kind === 'rename') {
    if (typeof op.from !== 'string' || !op.from.trim() || typeof op.newName !== 'string') {
      return { ok: false, error: 'rename 缺少源路径或新文件名' }
    }
    const newName = op.newName.trim()
    if (!newName || newName === '.' || newName === '..' || WINDOWS_ILLEGAL_NAME_RE.test(newName)) {
      return { ok: false, error: 'rename 新名称非法' }
    }
    try {
      validateSingleEntryName(newName, 'rename')
    } catch {
      return { ok: false, error: 'rename 新名称非法' }
    }
    const from = path.resolve(op.from)
    if (!isStrictDescendant(from, root)) return { ok: false, error: 'rename 源路径越界' }
    const to = path.join(path.dirname(from), newName)
    if (!isStrictDescendant(to, root)) return { ok: false, error: 'rename 目标路径越界' }
    return { ok: true, kind: 'rename', from, newName, to }
  }

  return { ok: false, error: `不支持的整理操作类型: ${kind}` }
}

/**
 * Propose a previewed, non-destructive root-level file organization plan for
 * loose files inside `workspaceRoot`. Never touches subdirectories, dotfiles,
 * or standard repository/project files.
 */
export function buildFileOrganizePlan(entriesInput, workspaceRoot, _options = {}) {
  const root = path.resolve(String(workspaceRoot || ''))
  const list = Array.isArray(entriesInput)
    ? entriesInput
    : entriesInput && Array.isArray(entriesInput.entries)
      ? entriesInput.entries
      : []

  const existingDirs = new Set()
  for (const entry of list) {
    if (entry && entry.dir && typeof entry.name === 'string') {
      existingDirs.add(entry.name.toLowerCase())
    }
  }

  const neededFolders = new Map()
  const moves = []

  for (const entry of list) {
    if (!entry || entry.dir === true || typeof entry.name !== 'string') continue
    if (isProtectedRootFile(entry.name)) continue
    const ext = path.extname(entry.name).toLowerCase()
    if (!ext) continue
    const rule = ORGANIZE_CATEGORY_RULES.find((item) => item.exts.has(ext))
    if (!rule) continue

    const from = path.resolve(entry.path || path.join(root, entry.name))
    const toDir = path.join(root, rule.folder)
    const candidate = {
      id: `move:${entry.name}`,
      kind: 'move',
      from,
      toDir,
      to: path.join(toDir, entry.name),
      name: entry.name,
      category: rule.category,
      categoryLabel: rule.label,
      relativeFrom: entry.name,
      relativeTo: `${rule.folder}/${entry.name}`,
    }
    const checked = validatePlanOperation(candidate, root)
    if (!checked.ok) continue

    if (!existingDirs.has(rule.folder.toLowerCase()) && !neededFolders.has(rule.folder)) {
      const mkdirOp = {
        id: `mkdir:${rule.folder}`,
        kind: 'mkdir',
        path: toDir,
        folder: rule.folder,
        category: rule.category,
        relativePath: `${rule.folder}/`,
      }
      if (validatePlanOperation(mkdirOp, root).ok) {
        neededFolders.set(rule.folder, mkdirOp)
      }
    }
    moves.push(candidate)
  }

  const operations = [...neededFolders.values(), ...moves]
  return {
    workspaceRoot: root,
    operations,
    moveCount: moves.length,
    mkdirCount: neededFolders.size,
  }
}

export function createSupervisorChatService(deps = {}) {
  const dataDir = deps.dataDir ? String(deps.dataDir) : ''
  const store = deps.store
  const archiveSessionFn = typeof deps.archiveSession === 'function' ? deps.archiveSession : null
  const unarchiveSessionFn = typeof deps.unarchiveSession === 'function' ? deps.unarchiveSession : null
  const listWorkspacesFn = typeof deps.listWorkspaces === 'function' ? deps.listWorkspaces : () => []
  const trash = deps.trash || null
  const pushHistoryFn = typeof deps.pushHistory === 'function' ? deps.pushHistory : () => {}
  const invalidateFilesFn = typeof deps.invalidateFiles === 'function' ? deps.invalidateFiles : () => {}
  const onSessionMutatedFn = typeof deps.onSessionMutated === 'function' ? deps.onSessionMutated : () => {}
  const onFilesMutatedFn = typeof deps.onFilesMutated === 'function' ? deps.onFilesMutated : () => {}
  const beginWriteFn = typeof deps.beginWrite === 'function' ? deps.beginWrite : () => {}
  const endWriteFn = typeof deps.endWrite === 'function' ? deps.endWrite : () => {}
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const onUsage = typeof deps.onUsage === 'function' ? deps.onUsage : null
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const injectedTimeoutSignal = typeof deps.timeoutSignal === 'function' ? deps.timeoutSignal : null
  const getLlm = typeof deps.llm === 'function' ? deps.llm : () => deps.llm || null
  const getModelController =
    typeof deps.modelController === 'function' ? deps.modelController : () => deps.modelController || null
  const readSettingsFn = typeof deps.readSettings === 'function' ? deps.readSettings : () => DEFAULT_SETTINGS

  const routerDir = supervisorRouterDir(dataDir)
  const internalWorkspaces = deps.internalWorkspaces || null

  function makeTimeoutSignal(ms) {
    if (injectedTimeoutSignal) {
      try {
        const sig = injectedTimeoutSignal(ms)
        if (sig) return sig
      } catch {
        /* Fall back to local AbortSignal. */
      }
    }
    // Use an unref'd AbortController timer (same as card-summary & supervisor-briefing)
    // so short-lived CLI/test processes never wait for the timeout window to expire.
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), ms)
    if (timer && typeof timer.unref === 'function') timer.unref()
    return abort.signal
  }

  function sc() {
    return resolveDep(deps.sessionController)
  }

  function metrics() {
    return resolveDep(deps.metricsService)
  }

  function resolveWorkspaceMeta(workspaceId) {
    const wsId = typeof workspaceId === 'string' ? workspaceId.trim() : ''
    if (!wsId) return null
    const list = listWorkspacesFn() || []
    return list.find((item) => item && String(item.id || item.workspaceId || '') === wsId) || null
  }

  async function readFileHeadDigest(filePath) {
    if (!filePath || typeof filePath !== 'string') return ''
    try {
      const resolved = path.resolve(filePath)
      const stat = await fsp.stat(resolved)
      if (!stat.isFile()) return '(目录)'
      const handle = await fsp.open(resolved, 'r')
      try {
        const len = Math.min(MAX_FILE_REF_BYTES, stat.size)
        const buf = Buffer.alloc(len)
        const { bytesRead } = await handle.read(buf, 0, len, 0)
        const slice = buf.subarray(0, bytesRead)
        if (slice.includes(0)) return `(二进制文件，${stat.size} 字节)`
        return clipText(slice.toString('utf8'), 2000) + (stat.size > len ? '\n...(已截断)' : '')
      } finally {
        await handle.close()
      }
    } catch {
      return '(文件不可读或不存在)'
    }
  }

  async function resolveReferenceDigests(refs) {
    const controller = sc()
    const m = metrics()
    const out = []

    for (const ref of Array.isArray(refs) ? refs.slice(0, 8) : []) {
      if (!ref || typeof ref !== 'object') continue
      const kind = String(ref.kind || '')
      if ((kind === 'session' || kind === 'subagent') && ref.sessionId) {
        let digest = ''
        if (controller && typeof controller.events === 'function') {
          try {
            const page = await controller.events(
              {
                address: { kind: 'session', sessionId: String(ref.sessionId) },
                maxMessages: 80,
                turnWindow: { minMessages: 12, minTurns: 6 },
              },
              makeTimeoutSignal(20000),
            )
            const records = page && Array.isArray(page.records) ? page.records : []
            digest = extractSessionContextDigest(records)
          } catch {
            digest = ''
          }
        }
        out.push({
          kind,
          id: String(ref.sessionId),
          label: String(ref.title || ref.sessionId),
          digest: digest || (ref.path ? `目录: ${ref.path}` : ''),
        })
        continue
      }

      if (kind === 'workspace' && (ref.workspaceId || ref.path)) {
        const meta = ref.workspaceId ? resolveWorkspaceMeta(ref.workspaceId) : null
        const wsPath = (meta && meta.path) || ref.path || ''
        const label = (meta && meta.title) || ref.title || wsPath || ref.workspaceId
        const parts = []
        if (wsPath) parts.push(`路径: ${wsPath}`)
        if (m && typeof m.briefingContext === 'function' && ref.workspaceId) {
          try {
            const ctx = await m.briefingContext(String(ref.workspaceId), { includeArchived: false })
            if (ctx && Array.isArray(ctx.parentSessions)) {
              const titles = ctx.parentSessions
                .slice(0, 5)
                .map((item) => item.title || item.sessionId)
                .filter(Boolean)
              if (titles.length > 0) parts.push(`近期普通会话: ${titles.join(', ')}`)
            }
          } catch {
            /* Best effort. */
          }
        }
        if (wsPath) {
          try {
            const tree = await listTree(wsPath)
            const names = (tree.entries || []).slice(0, 20).map((entry) => (entry.dir ? entry.name + '/' : entry.name))
            if (names.length > 0) parts.push(`根目录条目: ${names.join(', ')}`)
          } catch {
            /* Ignore unreadable folder. */
          }
        }
        out.push({ kind: 'workspace', id: String(ref.workspaceId || wsPath), label, digest: parts.join('\n') })
        continue
      }

      if (kind === 'file' && ref.path) {
        const digest = await readFileHeadDigest(ref.path)
        out.push({
          kind: 'file',
          id: ref.path,
          label: String(ref.title || path.basename(ref.path)),
          digest: `路径: ${ref.path}\n${digest}`,
        })
      }
    }

    return out
  }

  function projectionTitleOf(item) {
    const values = item && item.projections && item.projections.values ? item.projections.values : null
    if (!values || typeof values !== 'object') return ''
    for (const key of ['title', 'sessionTitle', 'session/title']) {
      const candidate = values[key]
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
      if (candidate && typeof candidate === 'object' && typeof candidate.title === 'string' && candidate.title.trim()) {
        return candidate.title.trim()
      }
    }
    return ''
  }

  function isKnownLocalSupervisorSession(storedState, sid) {
    if (!storedState || !sid) return false
    if (storedState.chatSessionId === sid) return true
    if (Array.isArray(storedState.archivedSessionIds) && storedState.archivedSessionIds.includes(sid)) return true
    if (Array.isArray(storedState.turns) && storedState.turns.some((t) => t && t.sessionId === sid)) return true
    if (storedState.sessionTitles && Object.prototype.hasOwnProperty.call(storedState.sessionTitles, sid)) {
      return true
    }
    return false
  }

  async function verifySupervisorSessionOwnership(controller, sid, stateRes, storedState) {
    if (!sid) return false
    const inlineCwd = stateRes && typeof stateRes.cwd === 'string' ? stateRes.cwd.trim() : ''
    if (inlineCwd) {
      return isAnySupervisorPath(inlineCwd, dataDir) || isHiddenSupervisorPath(inlineCwd, dataDir)
    }
    if (controller && typeof controller.list === 'function') {
      try {
        const listed = await controller.list({}, makeTimeoutSignal(12000))
        const items = listed && Array.isArray(listed.items) ? listed.items : []
        const found = items.find((item) => item && item.sessionId === sid)
        if (found) {
          const itemCwd = typeof found.cwd === 'string' ? found.cwd.trim() : ''
          if (!itemCwd) return isKnownLocalSupervisorSession(storedState, sid)
          return isAnySupervisorPath(itemCwd, dataDir) || isHiddenSupervisorPath(itemCwd, dataDir)
        }
      } catch {
        /* fall through */
      }
    }
    return isKnownLocalSupervisorSession(storedState, sid)
  }

  let withdrawing = false

  async function ensureRouterSession(controller, preferredSessionId = '') {
    const state = await store.readState()
    const explicitPreferred =
      typeof preferredSessionId === 'string' && preferredSessionId.trim() ? preferredSessionId.trim() : ''
    const targetId = explicitPreferred || state.chatSessionId
    if (targetId && typeof controller.state === 'function') {
      try {
        const s = await controller.state({ sessionId: targetId }, makeTimeoutSignal(10000))
        if (s) {
          const owned = await verifySupervisorSessionOwnership(controller, targetId, s, state)
          if (!owned) {
            if (explicitPreferred) {
              throw new Error('仅支持在 AI 总管专属会话中发送消息')
            }
          } else {
            if (state.chatSessionId !== targetId) await store.setChatSessionId(targetId)
            return { sessionId: targetId, state: s, created: false }
          }
        }
      } catch (err) {
        if (err && String(err.message || '').includes('仅支持在 AI 总管专属会话')) throw err
        // Session missing on Host: recreate cleanly below.
      }
    }
    if (targetId && typeof controller.state !== 'function') {
      const owned = await verifySupervisorSessionOwnership(controller, targetId, null, state)
      if (!owned) {
        if (explicitPreferred) {
          throw new Error('仅支持在 AI 总管专属会话中发送消息')
        }
      } else {
        if (state.chatSessionId !== targetId) await store.setChatSessionId(targetId)
        return { sessionId: targetId, state: {}, created: false }
      }
    }
    let targetCwd = routerDir
    let targetWorkspaceId = undefined
    if (internalWorkspaces && typeof internalWorkspaces.ensureWorkspace === 'function') {
      const ws = await internalWorkspaces.ensureWorkspace('supervisor')
      if (ws && ws.dir) targetCwd = ws.dir
      if (ws && ws.workspaceId) targetWorkspaceId = ws.workspaceId
    } else {
      await ensureDirectory(routerDir)
    }
    // DSH session.create accepts workspaceId OR cwd, never both.
    const createReq = targetWorkspaceId ? { workspaceId: targetWorkspaceId } : { cwd: targetCwd }
    const created = await controller.create(createReq)
    const newId = created && created.sessionId ? String(created.sessionId) : ''
    if (!newId) throw new Error('supervisorChat: 创建总管对话会话失败')
    if (internalWorkspaces && typeof internalWorkspaces.attachSessionTo === 'function') {
      await internalWorkspaces.attachSessionTo('supervisor', newId).catch(() => {})
    }
    await store.setChatSessionId(newId)
    try {
      onSessionMutatedFn()
    } catch {
      /* Best effort cache invalidation. */
    }
    return { sessionId: newId, state: {}, created: true }
  }

  async function ensureChatSession() {
    const controller = sc()
    if (!controller || typeof controller.create !== 'function') {
      throw new Error('session 服务不可用')
    }
    const ensured = await ensureRouterSession(controller)
    return { ok: true, sessionId: ensured.sessionId, created: ensured.created }
  }

  async function readAiSettings() {
    try {
      const raw = await readSettingsFn()
      return sanitizeSettings(raw || DEFAULT_SETTINGS).ai
    } catch {
      return DEFAULT_SETTINGS.ai
    }
  }

  async function summarizeTitleFromFirstInput(firstInput, sessionId = '') {
    const cleanInput = clipText(firstInput, 600)
    if (!cleanInput) return ''
    const llm = getLlm()
    if (!llm || typeof llm.stream !== 'function') return ''
    let catalog = null
    try {
      catalog = await readHostModelCatalog({
        modelController: getModelController,
        sessionController: sc,
      })
    } catch {
      catalog = null
    }
    const aiSettings = await readAiSettings()
    const spec = resolveSummaryModelSpec(aiSettings, catalog)
    if (!spec) return ''
    const result = await streamLlmText({
      llm,
      spec,
      systemPrompt: DEFAULT_CHAT_TITLE_PROMPT,
      userText: cleanInput,
      maxTokens: CHAT_TITLE_MAX_TOKENS,
      purpose: 'supervisor-chat-title',
      signal: makeTimeoutSignal(CHAT_TITLE_TIMEOUT_MS),
      onUsage,
      usageMeta: {
        kind: 'supervisor-chat',
        sessionId: String(sessionId || ''),
      },
      now,
    })
    if (!result || !result.ok || !result.text) return ''
    return sanitizeSessionTitle(result.text)
  }

  async function applySessionTitle(controller, sessionId, title) {
    const clean = sanitizeSessionTitle(title)
    if (!sessionId || !clean) return ''
    await store.setSessionTitle(sessionId, clean)
    if (controller && typeof controller.rename === 'function') {
      try {
        await controller.rename({ sessionId, title: clean })
      } catch {
        /* Host rename is best-effort; local store keeps the clean title. */
      }
    }
    return clean
  }

  function scheduleFirstTurnTitle(controller, sessionId, firstInput) {
    const cleanInput = String(firstInput || '').trim()
    if (!sessionId || !cleanInput) return Promise.resolve('')
    return (async () => {
      try {
        const summarized = await summarizeTitleFromFirstInput(cleanInput, sessionId)
        if (summarized) {
          await applySessionTitle(controller, sessionId, summarized)
          onLog({ event: 'supervisor-chat-title-summarized', sessionId })
          return summarized
        }
      } catch {
        /* Keep provisional clean title on LLM failure. */
      }
      return ''
    })()
  }

  async function listChatSessions({ includeArchived = true } = {}) {
    const state = await store.readState()
    const archivedSet = new Set(Array.isArray(state.archivedSessionIds) ? state.archivedSessionIds : [])
    const storedTitles = state.sessionTitles && typeof state.sessionTitles === 'object' ? state.sessionTitles : {}
    const controller = sc()

    const byId = new Map()
    if (controller && typeof controller.list === 'function') {
      try {
        const listed = await controller.list({}, makeTimeoutSignal(15000))
        const items = listed && Array.isArray(listed.items) ? listed.items : []
        for (const item of items) {
          if (!item || !item.sessionId) continue
          if (!isAnySupervisorPath(item.cwd, dataDir) && !isHiddenSupervisorPath(item.cwd, dataDir)) continue
          const sid = String(item.sessionId)
          const cleanStored = sanitizeSessionTitle(storedTitles[sid])
          const cleanHost = sanitizeSessionTitle(projectionTitleOf(item))
          byId.set(sid, {
            sessionId: sid,
            title: cleanStored || cleanHost,
            running: Boolean(item.running),
            blank: Boolean(item.blank),
            updatedAt: Number(item.updatedAt) || 0,
            turnCount: 0,
          })
        }
      } catch {
        /* Best-effort list; fall back to locally known turns/state. */
      }
    }

    const turnMetaBySid = new Map()
    for (const turn of Array.isArray(state.turns) ? state.turns : []) {
      if (!turn || !turn.sessionId) continue
      const sid = String(turn.sessionId)
      const existing = turnMetaBySid.get(sid) || { firstText: '', updatedAt: 0, count: 0 }
      if (!turn.rolledBackAt) existing.count += 1
      if (!existing.firstText && turn.userText) existing.firstText = sanitizeSessionTitle(turn.userText, 24)
      if ((Number(turn.createdAt) || 0) > existing.updatedAt) existing.updatedAt = Number(turn.createdAt) || 0
      turnMetaBySid.set(sid, existing)
    }

    for (const [sid, meta] of turnMetaBySid.entries()) {
      const cleanStored = sanitizeSessionTitle(storedTitles[sid])
      const prev = byId.get(sid)
      if (prev) {
        if (!prev.title) prev.title = cleanStored || meta.firstText
        prev.turnCount = meta.count
        if (meta.updatedAt > prev.updatedAt) prev.updatedAt = meta.updatedAt
      } else {
        byId.set(sid, {
          sessionId: sid,
          title: cleanStored || meta.firstText || '',
          running: false,
          blank: meta.count === 0,
          updatedAt: meta.updatedAt,
          turnCount: meta.count,
        })
      }
    }

    if (state.chatSessionId && !byId.has(state.chatSessionId)) {
      byId.set(state.chatSessionId, {
        sessionId: state.chatSessionId,
        title: sanitizeSessionTitle(storedTitles[state.chatSessionId]),
        running: false,
        blank: true,
        updatedAt: Number(state.updatedAt) || 0,
        turnCount: 0,
      })
    }

    for (const sid of archivedSet) {
      if (!byId.has(sid)) {
        byId.set(sid, {
          sessionId: sid,
          title: sanitizeSessionTitle(storedTitles[sid]),
          running: false,
          blank: false,
          updatedAt: Number(state.updatedAt) || 0,
          turnCount: 0,
        })
      }
    }

    const all = Array.from(byId.values()).map((entry) => ({
      ...entry,
      title: entry.title || (entry.blank ? '新对话' : `总管对话 ${entry.sessionId.slice(-6)}`),
      active: entry.sessionId === state.chatSessionId,
      archived: archivedSet.has(entry.sessionId),
    }))

    all.sort((left, right) => {
      if (left.active !== right.active) return left.active ? -1 : 1
      if (left.archived !== right.archived) return left.archived ? 1 : -1
      const diff = (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0)
      return diff !== 0 ? diff : right.sessionId.localeCompare(left.sessionId)
    })

    const archivedCount = all.filter((item) => item.archived).length
    const activeCount = all.length - archivedCount
    const sessions = includeArchived ? all : all.filter((item) => !item.archived)
    return {
      ok: true,
      sessionId: state.chatSessionId,
      sessions,
      activeCount,
      archivedCount,
    }
  }

  async function switchChatSession({ sessionId = '' } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) throw new Error('supervisorChatSessions: 缺少目标 sessionId')
    const state = await store.readState()
    const owned = await verifySupervisorSessionOwnership(sc(), sid, null, state)
    if (!owned) {
      throw new Error('仅支持切换 AI 总管专属会话')
    }
    await store.setChatSessionId(sid)
    await store.appendOperation({
      kind: 'switch-chat-session',
      sessionId: sid,
    })
    onLog({ event: 'supervisor-chat-switch', sessionId: sid })
    return listChatSessions({ includeArchived: true })
  }

  async function archiveChatSession({ sessionId = '' } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) throw new Error('supervisorChatSessions: 缺少待归档 sessionId')
    const prev = await store.readState()
    await store.archiveChatSession(sid)
    if (archiveSessionFn) {
      try {
        await archiveSessionFn({ sessionId: sid })
      } catch {
        /* Hidden router sessions may not belong to a registered workspace. */
      }
    }
    let nextSessionId = prev.chatSessionId
    if (prev.chatSessionId === sid) {
      const listed = await listChatSessions({ includeArchived: false })
      const replacement = listed.sessions.find((item) => item.sessionId !== sid)
      nextSessionId = replacement ? replacement.sessionId : null
      await store.setChatSessionId(nextSessionId)
    }
    await store.appendOperation({
      kind: 'archive-chat-session',
      sessionId: sid,
      nextSessionId,
    })
    onLog({ event: 'supervisor-chat-archive', sessionId: sid, nextSessionId })
    const result = await listChatSessions({ includeArchived: true })
    return { ...result, archivedSessionId: sid }
  }

  async function unarchiveChatSession({ sessionId = '' } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) throw new Error('supervisorChatSessions: 缺少待恢复 sessionId')
    await store.unarchiveChatSession(sid)
    if (unarchiveSessionFn) {
      try {
        await unarchiveSessionFn({ sessionId: sid })
      } catch {
        /* Best-effort sync with workspace controller. */
      }
    }
    await store.appendOperation({
      kind: 'unarchive-chat-session',
      sessionId: sid,
    })
    onLog({ event: 'supervisor-chat-unarchive', sessionId: sid })
    const result = await listChatSessions({ includeArchived: true })
    return { ...result, unarchivedSessionId: sid }
  }

  function extractLastSeq(sessionState) {
    if (!sessionState || typeof sessionState !== 'object') return 0
    for (const key of ['throughSeq', 'lastSeq', 'seq', 'asOfSeq', 'cursor']) {
      const value = Number(sessionState[key])
      if (Number.isFinite(value) && value >= 0) return value
    }
    return 0
  }

  async function resolveTurnIdForOps(requestedTurnId) {
    if (requestedTurnId) return requestedTurnId
    const state = await store.readState()
    const activeSid = state.chatSessionId
    const matching = state.turns.filter((t) => t && !t.rolledBackAt && (!activeSid || t.sessionId === activeSid)).pop()
    return matching ? matching.turnId : null
  }

  async function getChatState({ workspaceId = '' } = {}) {
    const [state, mem, logCounts, checkpoints, listed] = await Promise.all([
      store.readState(),
      store.readMemory({ workspaceId }),
      store.countLogs(),
      store.listCheckpoints(),
      listChatSessions({ includeArchived: true }),
    ])
    const activeTurnMap = new Map()
    for (const cp of checkpoints) {
      if (cp && cp.turnId) activeTurnMap.set(cp.turnId, cp)
    }
    return {
      available: Boolean(sc()),
      sessionId: state.chatSessionId,
      routerDir,
      sessions: listed.sessions,
      activeSessionCount: listed.activeCount,
      archivedSessionCount: listed.archivedCount,
      turns: state.turns.map((turn) => {
        const cp = activeTurnMap.get(turn.turnId)
        return {
          ...turn,
          opsCount: cp && Array.isArray(cp.ops) ? cp.ops.length : 0,
        }
      }),
      memoryMeta: {
        globalUpdatedAt: mem.global.updatedAt,
        globalBytes: mem.global.bytes,
        workspaceUpdatedAt: mem.workspace.updatedAt,
        workspaceBytes: mem.workspace.bytes,
      },
      logCounts,
    }
  }

  async function sendMessage({
    text = '',
    refs = [],
    attachments = [],
    sessionId: requestedSessionId = '',
    workspaceId = '',
    mode = 'chat',
  } = {}) {
    if (mode === 'task') {
      return {
        ok: false,
        deferred: true,
        reason: 'Task 模式（阶段 3 长期项目与 Git 流水线）已按计划搁置，当前仅保留入口，请切回 Chat 模式。',
      }
    }
    const cleanText = String(text == null ? '' : text).trim()
    const validAttachments = (Array.isArray(attachments) ? attachments : [])
      .filter((item) => item && typeof item === 'object' && typeof item.receiptId === 'string' && item.receiptId.trim())
      .map((item) => ({
        type: 'file',
        receiptId: String(item.receiptId).trim(),
        name: typeof item.name === 'string' ? item.name.trim() : '',
      }))
    if (!cleanText && validAttachments.length === 0) {
      throw new Error('supervisorChatSend: 消息与附件不能同时为空')
    }
    const controller = sc()
    if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      throw new Error('session 服务不可用')
    }

    const ensured = await ensureRouterSession(controller, requestedSessionId)
    const sessionId = ensured.sessionId

    let beforeSeq = extractLastSeq(ensured.state)
    if (beforeSeq === 0 && typeof controller.events === 'function') {
      try {
        const ev = await controller.events(
          {
            address: { kind: 'session', sessionId },
            maxMessages: 20,
          },
          makeTimeoutSignal(20000),
        )
        const records = ev && Array.isArray(ev.records) ? ev.records : []
        for (const r of records) {
          const inner = eventOf(r)
          const seq = Number((inner && inner.seq) || (r && r.seq) || 0)
          if (seq > beforeSeq) beforeSeq = seq
        }
      } catch {
        /* Keep 0 if empty. */
      }
    }

    const [refsContext, mem] = await Promise.all([resolveReferenceDigests(refs), store.readMemory({ workspaceId })])
    const focusedWorkspace = resolveWorkspaceMeta(workspaceId)
    const composedPrompt = buildSupervisorPrompt({
      userText: cleanText,
      refsContext,
      globalMemory: mem.global.content,
      workspaceMemory: mem.workspace.content,
      focusedWorkspace,
    })

    const promptContent = []
    if (composedPrompt) promptContent.push({ type: 'text', text: composedPrompt })
    for (const att of validAttachments) {
      promptContent.push({ type: 'file', receiptId: att.receiptId })
    }

    const requestId = crypto.randomUUID()
    await controller.prompt(
      {
        sessionId,
        requestId,
        mode: 'queue',
        content: promptContent,
      },
      makeTimeoutSignal(20000),
    )

    // Persist turn state & immutable message log ONLY after Host accepts prompt.
    await store.unarchiveChatSession(sessionId)

    const turnId = `turn-${now()}-${crypto.randomUUID().slice(0, 6)}`
    const userSeqEstimate = beforeSeq + 1
    const attachmentNames = validAttachments.map((a) => a.name).filter(Boolean)
    const loggedUserText = cleanText || (attachmentNames.length > 0 ? `[附件] ${attachmentNames.join('、')}` : '[附件]')

    await store.createCheckpoint({
      turnId,
      sessionId,
      beforeSeq,
      userSeq: userSeqEstimate,
      userText: cleanText,
      refs: Array.isArray(refs) ? refs.slice(0, 24) : [],
    })
    await store.appendMessage({
      kind: 'user',
      mode: 'chat',
      turnId,
      sessionId,
      beforeSeq,
      workspaceId: workspaceId || null,
      text: loggedUserText,
      refs: Array.isArray(refs) ? refs.map((r) => ({ kind: r.kind, id: r.id, title: r.title })).slice(0, 12) : [],
      ...(validAttachments.length > 0 ? { attachments: validAttachments.length } : {}),
    })

    // On the first turn of a Chat session, immediately set a clean provisional
    // title from the user's raw input (never the injected context block) and
    // asynchronously summarize a concise session title via LLM.
    const stateAfterSend = await store.readState()
    const hasStoredTitle = Boolean(
      stateAfterSend.sessionTitles && sanitizeSessionTitle(stateAfterSend.sessionTitles[sessionId]),
    )
    if (beforeSeq === 0 && !hasStoredTitle) {
      const rawTitleSource = cleanText || attachmentNames.join('、')
      const provisional = sanitizeSessionTitle(rawTitleSource, 20)
      if (provisional) {
        await applySessionTitle(controller, sessionId, provisional)
      }
      if (cleanText) {
        scheduleFirstTurnTitle(controller, sessionId, cleanText).catch(() => {})
      }
    }

    onLog({
      event: 'supervisor-chat-send',
      sessionId,
      turnId,
      refs: refsContext.length,
      attachments: validAttachments.length,
    })
    return { ok: true, sessionId, turnId, beforeSeq, requestId }
  }

  async function logAssistantReply({ sessionId = '', seq = null, text = '', turnId = null } = {}) {
    const sid = String(sessionId || '').trim()
    const cleanText = String(text == null ? '' : text).trim()
    if (!sid || !cleanText) return { logged: false }
    const duplicate = await store.hasLoggedReply({ sessionId: sid, seq, turnId })
    if (duplicate) return { logged: false, duplicate: true }
    await store.appendMessage({
      kind: 'assistant',
      mode: 'chat',
      sessionId: sid,
      seq: Number.isFinite(Number(seq)) ? Number(seq) : null,
      turnId: turnId || null,
      text: cleanText,
    })
    return { logged: true }
  }

  async function resetChat({ reason = 'user-reset' } = {}) {
    const prev = await store.readState()
    await store.setChatSessionId(null)
    await store.appendMessage({
      kind: 'reset',
      prevSessionId: prev.chatSessionId,
      reason: String(reason || 'user-reset'),
    })
    await store.appendOperation({
      kind: 'reset-chat',
      prevSessionId: prev.chatSessionId,
      reason: String(reason || 'user-reset'),
    })
    onLog({ event: 'supervisor-chat-reset', prevSessionId: prev.chatSessionId })
    return { ok: true, sessionId: null }
  }

  async function executeRollbackOp(op) {
    if (!op || typeof op !== 'object') return { ok: false, error: '无效回滚项' }
    if (op.kind === 'archive-session') {
      if (!unarchiveSessionFn) throw new Error('unarchiveSession 服务不可用')
      await unarchiveSessionFn({ sessionId: op.sessionId })
      return { ok: true, kind: op.kind, sessionId: op.sessionId }
    }
    if (op.kind === 'rename') {
      const dirs = [path.dirname(op.to)].filter(Boolean)
      if (dirs.length > 0) beginWriteFn(dirs)
      try {
        await renameTree(op.to, path.basename(op.from))
      } finally {
        if (dirs.length > 0) endWriteFn(dirs)
      }
      return { ok: true, kind: op.kind, from: op.to, to: op.from }
    }
    if (op.kind === 'move') {
      const dirs = Array.from(new Set([path.dirname(op.from), path.dirname(op.to)].filter(Boolean)))
      await ensureDirectory(path.dirname(op.from))
      if (dirs.length > 0) beginWriteFn(dirs)
      try {
        await copyTree(op.to, op.from, { mode: 'move', conflict: 'rename', exactTarget: true })
      } finally {
        if (dirs.length > 0) endWriteFn(dirs)
      }
      return { ok: true, kind: op.kind, from: op.to, to: op.from }
    }
    if (op.kind === 'mkdir') {
      const dirs = [path.dirname(op.path)].filter(Boolean)
      if (dirs.length > 0) beginWriteFn(dirs)
      try {
        await fsp.rmdir(op.path)
      } catch (error) {
        if (error && error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') {
          throw error
        }
      } finally {
        if (dirs.length > 0) endWriteFn(dirs)
      }
      return { ok: true, kind: op.kind, path: op.path }
    }
    if (op.kind === 'trash') {
      if (!trash || typeof trash.restore !== 'function') throw new Error('trash.restore 不可用')
      await trash.restore(op.trashId || op.id)
      return { ok: true, kind: op.kind, trashId: op.trashId || op.id }
    }
    if (op.kind === 'file-backup') {
      if (!op.backupPath || !op.originalPath) throw new Error('缺少文件备份路径')
      const dirs = [path.dirname(op.originalPath)].filter(Boolean)
      await ensureDirectory(path.dirname(op.originalPath))
      if (dirs.length > 0) beginWriteFn(dirs)
      try {
        await fsp.copyFile(op.backupPath, op.originalPath)
      } finally {
        if (dirs.length > 0) endWriteFn(dirs)
      }
      return { ok: true, kind: op.kind, originalPath: op.originalPath }
    }
    return { ok: false, error: `未知回滚类型: ${op.kind}` }
  }

  async function withdrawTurn({ turnId = '', preview = true } = {}) {
    const target = await store.readCheckpoint(turnId)
    if (!target) throw new Error('未找到对应的消息 Checkpoint')
    if (target.rolledBackAt) {
      return { ok: false, error: '该轮消息已撤回，不可重复撤回' }
    }
    const allForSession = await store.listCheckpoints(target.sessionId)
    const targetIdx = allForSession.findIndex((item) => item.turnId === target.turnId)
    const affected = (targetIdx >= 0 ? allForSession.slice(targetIdx) : [target]).filter((item) => !item.rolledBackAt)

    // Reverse chronological order: newest turn's last op -> oldest turn's first op
    const reverseOps = []
    for (let i = affected.length - 1; i >= 0; i -= 1) {
      const cp = affected[i]
      const ops = Array.isArray(cp.ops) ? cp.ops : []
      for (let j = ops.length - 1; j >= 0; j -= 1) {
        reverseOps.push({ ...ops[j], turnId: cp.turnId })
      }
    }

    if (preview) {
      return {
        ok: true,
        preview: true,
        turnId: target.turnId,
        sessionId: target.sessionId,
        beforeSeq: target.beforeSeq,
        refillText: target.userText || '',
        refillRefs: target.refs || [],
        affectedTurnCount: affected.length,
        operations: reverseOps,
      }
    }

    if (withdrawing) {
      throw new Error('正在撤回中，请稍候')
    }
    withdrawing = true
    try {
      const controller = sc()
      if (target.beforeSeq > 0 && (!controller || typeof controller.fork !== 'function')) {
        throw new Error('sessionFork 服务不可用，无法回退对话')
      }

      const survivingEarlier = (targetIdx > 0 ? allForSession.slice(0, targetIdx) : []).filter(
        (item) => !item.rolledBackAt,
      )

      if (controller && typeof controller.cancel === 'function' && target.sessionId) {
        await Promise.resolve(controller.cancel({ sessionId: target.sessionId }, makeTimeoutSignal(8000))).catch(
          () => {},
        )
      }

      let nextSessionId = null
      if (target.beforeSeq > 0) {
        const forked = await controller.fork({ sessionId: target.sessionId, atSeq: target.beforeSeq })
        nextSessionId = forked && forked.sessionId ? String(forked.sessionId) : null
        if (!nextSessionId) {
          throw new Error('sessionFork 未返回有效会话 ID，无法回退对话')
        }
        if (internalWorkspaces && typeof internalWorkspaces.attachSessionTo === 'function') {
          await internalWorkspaces.attachSessionTo('supervisor', nextSessionId).catch(() => {})
        }
      }

      const rolledBackOps = []
      const failedOps = []
      for (const op of reverseOps) {
        try {
          const res = await executeRollbackOp(op)
          if (res.ok) rolledBackOps.push(res)
          else failedOps.push({ op, error: res.error || '回滚失败' })
        } catch (error) {
          failedOps.push({ op, error: String((error && error.message) || error) })
        }
      }

      await store.setChatSessionId(nextSessionId)
      if (nextSessionId && survivingEarlier.length > 0 && typeof store.rebindCheckpointsSession === 'function') {
        await store.rebindCheckpointsSession(
          survivingEarlier.map((item) => item.turnId),
          nextSessionId,
        )
      }
      try {
        onSessionMutatedFn()
      } catch {
        /* Best effort cache invalidation. */
      }

      const summary = {
        rolledBackCount: rolledBackOps.length,
        failedCount: failedOps.length,
        nextSessionId,
      }
      await store.markCheckpointRolledBack(
        affected.map((item) => item.turnId),
        summary,
      )

      await store.appendMessage({
        kind: 'withdraw',
        turnId: target.turnId,
        prevSessionId: target.sessionId,
        nextSessionId,
        beforeSeq: target.beforeSeq,
        refillText: target.userText || '',
        affectedTurns: affected.map((item) => item.turnId),
      })
      await store.appendOperation({
        kind: 'withdraw-rollback',
        turnId: target.turnId,
        prevSessionId: target.sessionId,
        nextSessionId,
        rolledBackOps,
        failedOps,
      })

      if (rolledBackOps.some((item) => item.kind !== 'archive-session')) {
        invalidateFilesFn()
      }
      onLog({
        event: 'supervisor-chat-withdraw',
        turnId: target.turnId,
        rolledBack: rolledBackOps.length,
        failed: failedOps.length,
      })

      return {
        ok: true,
        preview: false,
        sessionId: nextSessionId,
        refillText: target.userText || '',
        refillRefs: target.refs || [],
        affectedTurnCount: affected.length,
        rolledBackOps,
        failedOps,
      }
    } finally {
      withdrawing = false
    }
  }

  async function scanStaleSessions({ workspaceId = '', staleDays = 7 } = {}) {
    const m = metrics()
    if (!m || typeof m.allOrdinarySessions !== 'function') {
      throw new Error('workspaceMetrics.allOrdinarySessions 不可用')
    }
    const rows = await m.allOrdinarySessions({ workspaceId: workspaceId || undefined })
    const candidates = selectStaleSessions(rows, {
      now: now(),
      staleDays,
      workspaceId: workspaceId || null,
    })
    return {
      candidates,
      staleDays: Math.max(1, Math.min(365, Math.floor(Number(staleDays) || 7))),
      scannedAt: now(),
    }
  }

  async function archiveStaleSessions({ sessionIds = [], workspaceId = '', turnId = null } = {}) {
    if (!archiveSessionFn) throw new Error('archiveSession 服务不可用')
    const ids = Array.from(
      new Set((Array.isArray(sessionIds) ? sessionIds : []).map((x) => String(x || '').trim()).filter(Boolean)),
    )
    const activeTurnId = await resolveTurnIdForOps(turnId)
    const archived = []
    const failed = []
    let archivedSessionIds = null

    for (const sid of ids) {
      try {
        const res = await archiveSessionFn({ sessionId: sid })
        if (res && Array.isArray(res.archivedSessionIds)) archivedSessionIds = res.archivedSessionIds.slice()
        archived.push(sid)
        if (activeTurnId) {
          await store.recordCheckpointOp(activeTurnId, {
            kind: 'archive-session',
            sessionId: sid,
            workspaceId: workspaceId || null,
            label: `取消归档会话 ${sid.slice(0, 12)}`,
          })
        }
      } catch (error) {
        failed.push({ sessionId: sid, error: String((error && error.message) || error) })
      }
    }

    await store.appendOperation({
      kind: 'batch-archive',
      workspaceId: workspaceId || null,
      turnId: activeTurnId,
      requestedCount: ids.length,
      archived,
      failed,
    })
    onLog({ event: 'supervisor-stale-archive', archived: archived.length, failed: failed.length })
    return { ok: true, archived, failed, archivedSessionIds }
  }

  async function previewFileOrganize({ workspaceId = '' } = {}) {
    const ws = resolveWorkspaceMeta(workspaceId)
    if (!ws || !ws.path) throw new Error('请选择有效的工作区后再预览整理方案')
    const listing = await listTree(ws.path)
    const plan = buildFileOrganizePlan(listing.entries, ws.path)
    return {
      ok: true,
      workspaceId: ws.id || workspaceId,
      workspaceTitle: ws.title || path.basename(ws.path),
      ...plan,
    }
  }

  async function executeFileOrganize({ workspaceId = '', operations = [], turnId = null } = {}) {
    const ws = resolveWorkspaceMeta(workspaceId)
    if (!ws || !ws.path) throw new Error('请选择有效的工作区后再执行整理')
    const root = path.resolve(ws.path)
    const realRoot = await rawFsp.realpath(root)

    async function assertNoSymlinkEscape(candidateAbs, { mustExist = false } = {}) {
      if (!isStrictDescendant(candidateAbs, root)) {
        throw new Error('整理路径越界或触及受保护目录')
      }
      const resolved = path.resolve(candidateAbs)
      const rel = path.relative(root, resolved)
      const segments = rel.split(/[\\/]+/).filter(Boolean)
      let cur = root
      let deepestExisting = root
      for (const seg of segments) {
        cur = path.join(cur, seg)
        try {
          const stat = await rawFsp.lstat(cur)
          if (stat.isSymbolicLink()) {
            throw new Error('拒绝穿过符号链接或目录联接操作文件')
          }
          deepestExisting = cur
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            if (mustExist) {
              throw new Error('目标路径不存在')
            }
            break
          }
          throw err
        }
      }
      const realDeepest = await rawFsp.realpath(deepestExisting)
      if (deepestExisting === root) {
        if (realDeepest.toLowerCase() !== realRoot.toLowerCase()) {
          throw new Error('工作区根目录解析异常')
        }
        return
      }
      const realRel = path.relative(realRoot, realDeepest)
      if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new Error('整理目标解析路径超出工作区根目录')
      }
    }

    async function assertOpPathsSafe(op) {
      if (op.kind === 'mkdir') {
        await assertNoSymlinkEscape(op.path, { mustExist: false })
        return
      }
      if (op.kind === 'move') {
        await assertNoSymlinkEscape(op.from, { mustExist: true })
        await assertNoSymlinkEscape(op.toDir, { mustExist: false })
        await assertNoSymlinkEscape(op.to, { mustExist: false })
        return
      }
      if (op.kind === 'rename') {
        await assertNoSymlinkEscape(op.from, { mustExist: true })
        await assertNoSymlinkEscape(op.to, { mustExist: false })
      }
    }

    const validated = []
    for (const rawOp of Array.isArray(operations) ? operations : []) {
      const check = validatePlanOperation(rawOp, root)
      if (!check.ok) throw new Error(check.error || '整理方案校验失败')
      await assertOpPathsSafe(check)
      validated.push(check)
    }
    if (validated.length === 0) return { ok: true, done: [], failed: [], historyPushed: false }

    const activeTurnId = await resolveTurnIdForOps(turnId)
    const done = []
    const failed = []
    const historySteps = []
    const touchedPaths = []

    for (const op of validated) {
      try {
        await assertOpPathsSafe(op)
        if (op.kind === 'mkdir') {
          let existed = false
          try {
            existed = (await rawFsp.lstat(op.path)).isDirectory()
          } catch {
            existed = false
          }
          await ensureDirectory(op.path)
          done.push({ kind: 'mkdir', path: op.path, existed })
          touchedPaths.push(op.path)
          if (!existed) {
            historySteps.push({ kind: 'mkdir', path: op.path })
            if (activeTurnId) {
              await store.recordCheckpointOp(activeTurnId, {
                kind: 'mkdir',
                path: op.path,
                label: `移除新建目录 ${path.basename(op.path)}`,
              })
            }
          }
          continue
        }

        if (op.kind === 'move') {
          await ensureDirectory(op.toDir)
          beginWriteFn([op.toDir])
          let res = null
          try {
            res = await copyTree(op.from, op.toDir, { mode: 'move', conflict: 'rename' })
          } finally {
            endWriteFn([op.toDir])
          }
          done.push({ kind: 'move', from: res.source, to: res.destination })
          touchedPaths.push(res.source, res.destination)
          historySteps.push({ kind: 'move', from: res.source, to: res.destination })
          if (activeTurnId) {
            await store.recordCheckpointOp(activeTurnId, {
              kind: 'move',
              from: res.source,
              to: res.destination,
              label: `移回文件 ${path.basename(res.source)}`,
            })
          }
          continue
        }

        if (op.kind === 'rename') {
          const res = await renameTree(op.from, op.newName)
          if (!res.unchanged) {
            done.push({ kind: 'rename', from: res.source, to: res.destination })
            touchedPaths.push(res.source, res.destination)
            historySteps.push({ kind: 'rename', from: res.source, to: res.destination })
            if (activeTurnId) {
              await store.recordCheckpointOp(activeTurnId, {
                kind: 'rename',
                from: res.source,
                to: res.destination,
                label: `还原重命名 ${path.basename(res.source)}`,
              })
            }
          }
        }
      } catch (error) {
        failed.push({ op, error: String((error && error.message) || error) })
      }
    }

    let historyPushed = false
    if (historySteps.length > 0) {
      pushHistoryFn({ kind: 'supervisor-organize', steps: historySteps, label: 'AI 总管整理文件' })
      historyPushed = true
      invalidateFilesFn(touchedPaths)
    }
    const movedForSync = done
      .filter((item) => item && (item.kind === 'move' || item.kind === 'rename') && item.from && item.to)
      .map((item) => ({ from: item.from, to: item.to }))
    if (movedForSync.length > 0) {
      try {
        await onFilesMutatedFn({ moved: movedForSync, deleted: [], added: [] })
      } catch {
        /* Best effort Toaster/Prism sync. */
      }
    }

    await store.appendOperation({
      kind: 'file-organize',
      workspaceId: ws.id || workspaceId,
      workspaceTitle: ws.title || path.basename(root),
      turnId: activeTurnId,
      doneCount: done.length,
      failedCount: failed.length,
      done,
      failed,
    })
    onLog({
      event: 'supervisor-organize-files',
      workspaceId: ws.id || workspaceId,
      done: done.length,
      failed: failed.length,
    })
    return { ok: true, done, failed, historyPushed }
  }

  async function readMemoryAndLogs({ workspaceId = '', limit = 80 } = {}) {
    const [memory, messagesLog, operationsLog] = await Promise.all([
      store.readMemory({ workspaceId }),
      store.readLogs({ kind: 'messages', limit }),
      store.readLogs({ kind: 'operations', limit }),
    ])
    return {
      memory,
      logs: {
        messages: messagesLog,
        operations: operationsLog,
      },
    }
  }

  async function saveMemory({ scope = 'global', workspaceId = '', workspaceTitle = '', content = '' } = {}) {
    const ws = scope === 'workspace' ? resolveWorkspaceMeta(workspaceId) : null
    return store.writeMemory({
      scope,
      workspaceId,
      workspaceTitle: workspaceTitle || (ws && ws.title) || workspaceId,
      content,
    })
  }

  return {
    routerDir,
    getChatState,
    ensureChatSession,
    listChatSessions,
    switchChatSession,
    archiveChatSession,
    unarchiveChatSession,
    sendMessage,
    logAssistantReply,
    resetChat,
    withdrawTurn,
    scanStaleSessions,
    archiveStaleSessions,
    previewFileOrganize,
    executeFileOrganize,
    readMemoryAndLogs,
    saveMemory,
    isDirectory: (p) => {
      try {
        return fs.statSync(p).isDirectory()
      } catch {
        return false
      }
    },
  }
}

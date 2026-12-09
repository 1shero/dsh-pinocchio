/**
 * Persistent storage, immutable audit ledger, layered memory, and turn
 * checkpoints for the M9.5-S2 AI Supervisor (`Chat` mode).
 *
 * Disk layout under `<DATA_DIR>/supervisor/`:
 * - `state.json`: active `chatSessionId` + latest 100 turn summaries
 * - `logs/messages.jsonl`: append-only immutable user/assistant/reset/withdraw log
 * - `logs/operations.jsonl`: append-only immutable governance/memory/rollback ledger
 * - `memory/global.md` & `memory/workspaces/<key>.md` + `workspaces/index.json`
 * - `checkpoints/<turnId>/manifest.json` & `backups/*`
 *
 * Separate sibling directory under `<DATA_DIR>`:
 * - `supervisor-router/`: hidden cwd for the global `Chat` session, strictly
 *   excluded from workspace/session listings.
 *
 * Zero module-level mutable state.
 */
import crypto from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'

export const SUPERVISOR_ROUTER_DIRNAME = 'supervisor-router'
export const MAX_MEMORY_BYTES = 64 * 1024
export const MAX_STORED_TURNS = 100
export const DEFAULT_LOG_READ_LIMIT = 80
export const MAX_LOG_READ_LIMIT = 300
export const MAX_LOG_BYTES = 2 * 1024 * 1024
export const MAX_BACKUP_FILE_BYTES = 16 * 1024 * 1024
export const MAX_STORED_CHECKPOINTS = 200
const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

function sha1(value) {
  return crypto
    .createHash('sha1')
    .update(String(value == null ? '' : value))
    .digest('hex')
}

function normalizeSlashPath(value) {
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
    // Preserve Windows drive root like `c:/`
    if (/^[a-zA-Z]:\/$/.test(normalized)) break
    normalized = normalized.slice(0, -1)
  }
  return normalized.toLowerCase()
}

/** Absolute path of the hidden Chat router cwd under DATA_DIR. */
export function supervisorRouterDir(dataDir) {
  if (!dataDir || typeof dataDir !== 'string' || !dataDir.trim()) return ''
  return path.resolve(dataDir, SUPERVISOR_ROUTER_DIRNAME)
}

/**
 * True iff `targetPath` equals or lies inside `<dataDir>/supervisor-router`.
 * Case-insensitive with boundary check so sibling directories such as
 * `supervisor-router-2` never false-match.
 */
export function isHiddenSupervisorPath(targetPath, dataDir) {
  const target = normalizeSlashPath(targetPath)
  const rootDir = supervisorRouterDir(dataDir)
  const root = normalizeSlashPath(rootDir)
  if (!target || !root) return false
  if (target === root) return true
  const prefix = root.endsWith('/') ? root : root + '/'
  return target.startsWith(prefix)
}

/** Deterministic Windows-safe filename stem for a workspace long-term memory file. */
export function workspaceMemoryKey(workspaceId) {
  const raw = String(workspaceId == null ? '' : workspaceId).trim()
  const hash = sha1(raw).slice(0, 8)
  const sanitized = raw
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  const prefix = sanitized || 'ws'
  return `${prefix}-${hash}`
}

function sanitizeTurnId(turnId) {
  const cleaned = String(turnId == null ? '' : turnId)
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('supervisor-store: 无效的 turnId')
  }
  return cleaned.slice(0, 96)
}

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true })
}

async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch (error) {
    if (error && error.code === 'ENOENT') return fallback
    return fallback
  }
}

async function writeTextAtomic(filePath, text) {
  await ensureDir(path.dirname(filePath))
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`
  await fsp.writeFile(tmp, text, 'utf8')
  let lastError = null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await fsp.rename(tmp, filePath)
      return
    } catch (error) {
      lastError = error
      if (!error || !RETRYABLE_FS_CODES.has(error.code) || attempt === 5) break
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
  await fsp.unlink(tmp).catch(() => {})
  if (lastError) throw lastError
}

async function writeJsonAtomic(filePath, data) {
  await writeTextAtomic(filePath, JSON.stringify(data, null, 2))
}

async function readTextSafe(filePath) {
  try {
    const [text, stat] = await Promise.all([fsp.readFile(filePath, 'utf8'), fsp.stat(filePath)])
    return {
      exists: true,
      content: text,
      updatedAt: Number(stat.mtimeMs) || null,
      bytes: Buffer.byteLength(text, 'utf8'),
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { exists: false, content: '', updatedAt: null, bytes: 0 }
    }
    throw error
  }
}

function clampLogLimit(value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_LOG_READ_LIMIT
  return Math.min(MAX_LOG_READ_LIMIT, Math.max(1, Math.floor(num)))
}

function normalizeTurnSummary(turn) {
  if (!turn || typeof turn !== 'object') return null
  const turnId = typeof turn.turnId === 'string' && turn.turnId.trim() ? turn.turnId.trim() : ''
  const sessionId = typeof turn.sessionId === 'string' && turn.sessionId.trim() ? turn.sessionId.trim() : ''
  if (!turnId || !sessionId) return null
  return {
    turnId,
    sessionId,
    beforeSeq: Number.isFinite(Number(turn.beforeSeq)) ? Number(turn.beforeSeq) : 0,
    userSeq: Number.isFinite(Number(turn.userSeq)) ? Number(turn.userSeq) : null,
    userText: typeof turn.userText === 'string' ? turn.userText : '',
    refs: Array.isArray(turn.refs) ? turn.refs.slice(0, 24) : [],
    createdAt: Number.isFinite(Number(turn.createdAt)) ? Number(turn.createdAt) : 0,
    rolledBackAt: Number.isFinite(Number(turn.rolledBackAt)) ? Number(turn.rolledBackAt) : null,
  }
}

export function createSupervisorStore(options = {}) {
  const dataDir = options && options.dataDir ? String(options.dataDir) : ''
  if (!dataDir) throw new Error('createSupervisorStore: dataDir 不能为空')
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  const baseDir = path.resolve(dataDir, 'supervisor')
  const stateFile = path.join(baseDir, 'state.json')
  const logsDir = path.join(baseDir, 'logs')
  const messagesLogFile = path.join(logsDir, 'messages.jsonl')
  const operationsLogFile = path.join(logsDir, 'operations.jsonl')
  const memoryDir = path.join(baseDir, 'memory')
  const globalMemoryFile = path.join(memoryDir, 'global.md')
  const workspaceMemoryDir = path.join(memoryDir, 'workspaces')
  const workspaceMemoryIndexFile = path.join(workspaceMemoryDir, 'index.json')
  const checkpointsDir = path.join(baseDir, 'checkpoints')

  let writeChain = Promise.resolve()
  function runSerialized(fn) {
    const next = writeChain.then(fn, fn)
    writeChain = next.catch(() => {})
    return next
  }

  function logPathFor(kind) {
    return kind === 'operations' ? operationsLogFile : messagesLogFile
  }

  function normalizeSessionIdList(rawList) {
    const seen = new Set()
    const out = []
    for (const item of Array.isArray(rawList) ? rawList : []) {
      const sid = typeof item === 'string' && item.trim() ? item.trim() : ''
      if (!sid || seen.has(sid)) continue
      seen.add(sid)
      out.push(sid)
    }
    return out
  }

  function normalizeSessionTitles(rawMap) {
    const out = {}
    if (!rawMap || typeof rawMap !== 'object') return out
    const entries = Object.entries(rawMap)
      .filter(([k, v]) => typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim())
      .slice(-200)
    for (const [k, v] of entries) {
      out[k.trim()] = v.trim().slice(0, 80)
    }
    return out
  }

  async function readState() {
    const raw = await readJsonSafe(stateFile, {})
    const turns = Array.isArray(raw.turns) ? raw.turns.map(normalizeTurnSummary).filter(Boolean) : []
    return {
      chatSessionId:
        typeof raw.chatSessionId === 'string' && raw.chatSessionId.trim() ? raw.chatSessionId.trim() : null,
      archivedSessionIds: normalizeSessionIdList(raw.archivedSessionIds),
      sessionTitles: normalizeSessionTitles(raw.sessionTitles),
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : null,
      turns: turns.slice(-MAX_STORED_TURNS),
    }
  }

  async function writeStateUnlocked(nextState) {
    const cleanTurns = (Array.isArray(nextState.turns) ? nextState.turns : [])
      .map(normalizeTurnSummary)
      .filter(Boolean)
      .slice(-MAX_STORED_TURNS)
    const payload = {
      chatSessionId:
        typeof nextState.chatSessionId === 'string' && nextState.chatSessionId.trim()
          ? nextState.chatSessionId.trim()
          : null,
      archivedSessionIds: normalizeSessionIdList(nextState.archivedSessionIds),
      sessionTitles: normalizeSessionTitles(nextState.sessionTitles),
      updatedAt: now(),
      turns: cleanTurns,
    }
    await writeJsonAtomic(stateFile, payload)
    return payload
  }

  async function writeState(nextState) {
    return runSerialized(() => writeStateUnlocked(nextState))
  }

  async function setChatSessionId(sessionId) {
    return runSerialized(async () => {
      const state = await readState()
      state.chatSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null
      return writeStateUnlocked(state)
    })
  }

  async function setSessionTitle(sessionId, title) {
    return runSerialized(async () => {
      const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : ''
      const cleanTitle = typeof title === 'string' && title.trim() ? title.trim().slice(0, 80) : ''
      if (!sid || !cleanTitle) return readState()
      const state = await readState()
      state.sessionTitles = Object.assign({}, state.sessionTitles, { [sid]: cleanTitle })
      return writeStateUnlocked(state)
    })
  }

  async function archiveChatSession(sessionId) {
    return runSerialized(async () => {
      const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : ''
      if (!sid) return readState()
      const state = await readState()
      if (!state.archivedSessionIds.includes(sid)) {
        state.archivedSessionIds.push(sid)
      }
      return writeStateUnlocked(state)
    })
  }

  async function unarchiveChatSession(sessionId) {
    return runSerialized(async () => {
      const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : ''
      if (!sid) return readState()
      const state = await readState()
      state.archivedSessionIds = state.archivedSessionIds.filter((item) => item !== sid)
      return writeStateUnlocked(state)
    })
  }

  async function recordTurnStateUnlocked(turn) {
    const summary = normalizeTurnSummary(turn)
    if (!summary) return readState()
    const state = await readState()
    const idx = state.turns.findIndex((item) => item.turnId === summary.turnId)
    if (idx >= 0) state.turns[idx] = summary
    else state.turns.push(summary)
    return writeStateUnlocked(state)
  }

  async function recordTurnState(turn) {
    return runSerialized(() => recordTurnStateUnlocked(turn))
  }

  async function appendLogUnlocked(kind, entry) {
    const file = logPathFor(kind)
    await ensureDir(logsDir)
    try {
      const stat = await fsp.stat(file)
      if (stat && stat.size > MAX_LOG_BYTES) {
        const raw = await fsp.readFile(file, 'utf8')
        const lines = raw.split(/\r?\n/).filter((line) => line.trim())
        const kept = lines.slice(-Math.max(1, Math.floor(lines.length / 2)))
        await writeTextAtomic(file, kept.length > 0 ? kept.join('\n') + '\n' : '')
      }
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        /* Best-effort rotation check. */
      }
    }
    const record = {
      id: entry && entry.id ? String(entry.id) : crypto.randomUUID(),
      t: entry && Number.isFinite(Number(entry.t)) ? Number(entry.t) : now(),
      ...(entry && typeof entry === 'object' ? entry : {}),
    }
    await fsp.appendFile(file, JSON.stringify(record) + '\n', 'utf8')
    return record
  }

  async function appendLog(kind, entry) {
    return runSerialized(() => appendLogUnlocked(kind, entry))
  }

  async function appendMessage(entry) {
    return appendLog('messages', entry)
  }

  async function appendOperation(entry) {
    return appendLog('operations', entry)
  }

  async function readAllLogEntries(kind) {
    const file = logPathFor(kind)
    let raw = ''
    try {
      raw = await fsp.readFile(file, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return []
      throw error
    }
    const entries = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object') entries.push(parsed)
      } catch {
        // Ignore truncated/corrupt tail lines cleanly.
      }
    }
    return entries
  }

  async function readLogs({ kind = 'messages', limit = DEFAULT_LOG_READ_LIMIT } = {}) {
    const targetKind = kind === 'operations' ? 'operations' : 'messages'
    const all = await readAllLogEntries(targetKind)
    const bounded = clampLogLimit(limit)
    const newestFirst = all.slice(-bounded).reverse()
    return {
      kind: targetKind,
      total: all.length,
      entries: newestFirst,
    }
  }

  async function countLogs() {
    const [messages, operations] = await Promise.all([readAllLogEntries('messages'), readAllLogEntries('operations')])
    return {
      messages: messages.length,
      operations: operations.length,
    }
  }

  async function hasLoggedReply({ sessionId, seq, turnId }) {
    if (!sessionId) return false
    const all = await readAllLogEntries('messages')
    return all.some((entry) => {
      if (!entry || entry.kind !== 'assistant' || entry.sessionId !== sessionId) return false
      if (Number.isFinite(Number(seq)) && Number(seq) > 0 && Number(entry.seq) === Number(seq)) return true
      if (turnId && entry.turnId && entry.turnId === turnId) return true
      return false
    })
  }

  async function readMemory({ workspaceId = '' } = {}) {
    const globalRes = await readTextSafe(globalMemoryFile)
    const wsId = typeof workspaceId === 'string' ? workspaceId.trim() : ''
    let workspaceRes = { exists: false, content: '', updatedAt: null, bytes: 0, key: null }
    if (wsId) {
      const key = workspaceMemoryKey(wsId)
      const wsPath = path.join(workspaceMemoryDir, `${key}.md`)
      const textRes = await readTextSafe(wsPath)
      workspaceRes = { ...textRes, key, workspaceId: wsId }
    }
    const index = await readJsonSafe(workspaceMemoryIndexFile, {})
    return {
      global: {
        content: globalRes.content,
        updatedAt: globalRes.updatedAt,
        bytes: globalRes.bytes,
      },
      workspace: workspaceRes,
      workspacesIndex: Object.values(index || {})
        .filter((item) => item && typeof item === 'object' && item.workspaceId)
        .sort((left, right) => (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0)),
    }
  }

  async function writeMemory({ scope = 'global', workspaceId = '', workspaceTitle = '', content = '' } = {}) {
    return runSerialized(async () => {
      const targetScope = scope === 'workspace' ? 'workspace' : 'global'
      const normalized = String(content == null ? '' : content).replace(/\r\n?/g, '\n')
      const bytes = Buffer.byteLength(normalized, 'utf8')
      if (bytes > MAX_MEMORY_BYTES) {
        throw new Error(`记忆内容超过 ${Math.floor(MAX_MEMORY_BYTES / 1024)} KB 上限`)
      }
      const ts = now()
      if (targetScope === 'global') {
        await writeTextAtomic(globalMemoryFile, normalized)
        await appendLogUnlocked('operations', {
          kind: 'memory-save',
          scope: 'global',
          workspaceId: null,
          bytes,
        })
        return { ok: true, scope: 'global', bytes, updatedAt: ts }
      }

      const wsId = typeof workspaceId === 'string' ? workspaceId.trim() : ''
      if (!wsId) throw new Error('writeMemory: workspace 模式需要有效的 workspaceId')
      const key = workspaceMemoryKey(wsId)
      const wsFile = path.join(workspaceMemoryDir, `${key}.md`)
      await writeTextAtomic(wsFile, normalized)

      const index = await readJsonSafe(workspaceMemoryIndexFile, {})
      index[key] = {
        key,
        workspaceId: wsId,
        workspaceTitle: String(workspaceTitle || wsId),
        updatedAt: ts,
        bytes,
      }
      await writeJsonAtomic(workspaceMemoryIndexFile, index)

      await appendLogUnlocked('operations', {
        kind: 'memory-save',
        scope: 'workspace',
        workspaceId: wsId,
        workspaceTitle: String(workspaceTitle || wsId),
        bytes,
      })
      return { ok: true, scope: 'workspace', workspaceId: wsId, key, bytes, updatedAt: ts }
    })
  }

  /**
   * Copy workspace-scoped long-term memory when a workspace folder is relocated
   * to a new workspaceId. Preserves existing target memory if already populated.
   */
  async function migrateWorkspaceMemory(fromWorkspaceId, toWorkspaceId, newWorkspaceTitle = '') {
    return runSerialized(async () => {
      const srcId = typeof fromWorkspaceId === 'string' ? fromWorkspaceId.trim() : ''
      const dstId = typeof toWorkspaceId === 'string' ? toWorkspaceId.trim() : ''
      if (!srcId || !dstId || srcId === dstId) return { ok: true, migrated: false }
      const srcKey = workspaceMemoryKey(srcId)
      const dstKey = workspaceMemoryKey(dstId)
      const srcFile = path.join(workspaceMemoryDir, `${srcKey}.md`)
      const dstFile = path.join(workspaceMemoryDir, `${dstKey}.md`)
      const srcRes = await readTextSafe(srcFile)
      if (!srcRes.exists || !srcRes.content) return { ok: true, migrated: false }
      const dstRes = await readTextSafe(dstFile)
      if (dstRes.exists && dstRes.content) return { ok: true, migrated: false, reason: 'target-exists' }

      const ts = now()
      await writeTextAtomic(dstFile, srcRes.content)
      const index = await readJsonSafe(workspaceMemoryIndexFile, {})
      const oldMeta = index && typeof index === 'object' ? index[srcKey] : null
      index[dstKey] = {
        key: dstKey,
        workspaceId: dstId,
        workspaceTitle: String(newWorkspaceTitle || (oldMeta && oldMeta.workspaceTitle) || dstId),
        updatedAt: ts,
        bytes: Buffer.byteLength(srcRes.content, 'utf8'),
      }
      await writeJsonAtomic(workspaceMemoryIndexFile, index)
      return { ok: true, migrated: true, fromKey: srcKey, toKey: dstKey }
    })
  }

  function checkpointManifestPath(turnId) {
    return path.join(checkpointsDir, sanitizeTurnId(turnId), 'manifest.json')
  }

  async function pruneOldCheckpointsUnlocked() {
    try {
      const existing = await listCheckpoints()
      if (existing.length <= MAX_STORED_CHECKPOINTS) return
      const overflow = existing.slice(0, existing.length - MAX_STORED_CHECKPOINTS)
      for (const old of overflow) {
        if (!old || !old.turnId) continue
        await fsp
          .rm(path.join(checkpointsDir, sanitizeTurnId(old.turnId)), { recursive: true, force: true })
          .catch(() => {})
      }
    } catch {
      /* Best-effort checkpoint pruning. */
    }
  }

  async function createCheckpoint({ turnId, sessionId, beforeSeq = 0, userSeq = null, userText = '', refs = [] } = {}) {
    return runSerialized(async () => {
      const safeTurn = sanitizeTurnId(turnId)
      const sid = String(sessionId || '').trim()
      if (!sid) throw new Error('createCheckpoint: sessionId 不能为空')
      const ts = now()
      const cleanRefs = Array.isArray(refs) ? refs.slice(0, 24) : []
      const manifest = {
        turnId: safeTurn,
        sessionId: sid,
        beforeSeq: Number.isFinite(Number(beforeSeq)) ? Number(beforeSeq) : 0,
        userSeq: Number.isFinite(Number(userSeq)) ? Number(userSeq) : null,
        userText: String(userText || ''),
        refs: cleanRefs,
        createdAt: ts,
        rolledBackAt: null,
        rollbackSummary: null,
        ops: [],
      }
      await writeJsonAtomic(checkpointManifestPath(safeTurn), manifest)
      await recordTurnStateUnlocked({
        turnId: safeTurn,
        sessionId: sid,
        beforeSeq: manifest.beforeSeq,
        userSeq: manifest.userSeq,
        userText: manifest.userText,
        refs: cleanRefs,
        createdAt: ts,
        rolledBackAt: null,
      })
      await pruneOldCheckpointsUnlocked()
      return manifest
    })
  }

  async function readCheckpoint(turnId) {
    if (!turnId) return null
    try {
      const filePath = checkpointManifestPath(turnId)
      const parsed = await readJsonSafe(filePath, null)
      return parsed && parsed.turnId ? parsed : null
    } catch {
      return null
    }
  }

  async function recordCheckpointOpUnlocked(turnId, op) {
    const manifest = await readCheckpoint(turnId)
    if (!manifest) return null
    const entry = {
      id: crypto.randomUUID(),
      at: now(),
      ...(op && typeof op === 'object' ? op : {}),
    }
    if (!Array.isArray(manifest.ops)) manifest.ops = []
    manifest.ops.push(entry)
    await writeJsonAtomic(checkpointManifestPath(manifest.turnId), manifest)
    return entry
  }

  async function recordCheckpointOp(turnId, op) {
    return runSerialized(() => recordCheckpointOpUnlocked(turnId, op))
  }

  async function backupFileForTurn(turnId, filePath) {
    return runSerialized(async () => {
      const safeTurn = sanitizeTurnId(turnId)
      const resolved = path.resolve(String(filePath || ''))
      const stat = await fsp.stat(resolved)
      if (!stat.isFile()) throw new Error('backupFileForTurn: 仅支持普通文件备份')
      if (stat.size > MAX_BACKUP_FILE_BYTES) {
        throw new Error(`backupFileForTurn: 文件超过 ${Math.floor(MAX_BACKUP_FILE_BYTES / (1024 * 1024))} MB 备份上限`)
      }
      const backupsDir = path.join(checkpointsDir, safeTurn, 'backups')
      await ensureDir(backupsDir)
      const ext = path.extname(resolved).slice(0, 16)
      const backupName = `${crypto.randomUUID()}${ext}`
      const backupPath = path.join(backupsDir, backupName)
      await fsp.copyFile(resolved, backupPath)
      const op = await recordCheckpointOpUnlocked(safeTurn, {
        kind: 'file-backup',
        originalPath: resolved,
        backupPath,
        label: `恢复文件 ${path.basename(resolved)}`,
      })
      return op
    })
  }

  async function listCheckpoints(sessionId = null) {
    let entries = []
    try {
      entries = await fsp.readdir(checkpointsDir, { withFileTypes: true })
    } catch (error) {
      if (error && error.code === 'ENOENT') return []
      throw error
    }
    const filterSid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null
    const list = []
    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue
      const manifest = await readJsonSafe(path.join(checkpointsDir, dirent.name, 'manifest.json'), null)
      if (!manifest || !manifest.turnId) continue
      if (filterSid && manifest.sessionId !== filterSid) continue
      list.push(manifest)
    }
    list.sort((left, right) => {
      const diff = (Number(left.createdAt) || 0) - (Number(right.createdAt) || 0)
      return diff !== 0 ? diff : String(left.turnId).localeCompare(String(right.turnId))
    })
    return list
  }

  async function markCheckpointRolledBack(turnIds, summary = null) {
    return runSerialized(async () => {
      const targets = Array.isArray(turnIds) ? turnIds : [turnIds]
      const ts = now()
      const markedSet = new Set()
      for (const id of targets) {
        if (!id) continue
        const manifest = await readCheckpoint(id)
        if (!manifest) continue
        manifest.rolledBackAt = ts
        manifest.rollbackSummary = summary
        await writeJsonAtomic(checkpointManifestPath(manifest.turnId), manifest)
        markedSet.add(manifest.turnId)
      }
      if (markedSet.size > 0) {
        const state = await readState()
        let changed = false
        for (const turn of state.turns) {
          if (markedSet.has(turn.turnId)) {
            turn.rolledBackAt = ts
            changed = true
          }
        }
        if (changed) await writeStateUnlocked(state)
      }
      return ts
    })
  }

  async function rebindCheckpointsSession(turnIds, nextSessionId) {
    return runSerialized(async () => {
      const nextSid = String(nextSessionId || '').trim()
      if (!nextSid) return 0
      const targets = Array.isArray(turnIds) ? turnIds : [turnIds]
      const reboundSet = new Set()
      for (const id of targets) {
        if (!id) continue
        const manifest = await readCheckpoint(id)
        if (!manifest || manifest.rolledBackAt) continue
        manifest.sessionId = nextSid
        await writeJsonAtomic(checkpointManifestPath(manifest.turnId), manifest)
        reboundSet.add(manifest.turnId)
      }
      if (reboundSet.size > 0) {
        const state = await readState()
        let changed = false
        for (const turn of state.turns) {
          if (reboundSet.has(turn.turnId)) {
            turn.sessionId = nextSid
            changed = true
          }
        }
        if (changed) await writeStateUnlocked(state)
      }
      return reboundSet.size
    })
  }

  return {
    baseDir,
    routerDir: supervisorRouterDir(dataDir),
    readState,
    setChatSessionId,
    setSessionTitle,
    archiveChatSession,
    unarchiveChatSession,
    recordTurnState,
    appendMessage,
    appendOperation,
    readLogs,
    countLogs,
    hasLoggedReply,
    readMemory,
    writeMemory,
    migrateWorkspaceMemory,
    createCheckpoint,
    readCheckpoint,
    recordCheckpointOp,
    backupFileForTurn,
    listCheckpoints,
    markCheckpointRolledBack,
    rebindCheckpointsSession,
  }
}

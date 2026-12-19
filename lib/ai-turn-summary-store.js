/**
 * Host-side WASM SQLite (`sql.js`) store for Wave 1 AI turn summaries and
 * in-plugin Fork lineage (`<cacheRoot>/summary/turn-summaries.db`).
 *
 * - Zero native `.node` addons, lazy initialization on first access;
 * - On-demand per-session queries only (never loads the whole table into memory);
 * - Ancestor lineage traversal (`session_forks`, cycle guard depth 32, `fork_at_seq`
 *   cut preference, `answer_hash + prompt_hash` final anchor) for zero-cost Fork sharing;
 * - Atomic temp-file + rename persistence, serialized write queue, Fail-Closed
 *   corrupt DB backup + rebuild, and `reset()` for `cacheClear` coordination.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { summaryDir } from './cache.js'
import { loadSqlJs, resolveSqlWasmDir } from './vendor-resolve.js'
import { turnDedupFingerprint } from './workspace-schedule.js'

const DB_FILENAME = 'turn-summaries.db'
const USAGE_DB_FILENAME = 'ai-usage-ledger.db'
const DEFAULT_MAX_LINEAGE_DEPTH = 32
const USAGE_FLUSH_DELAY_MS = 400
const USAGE_PRUNE_INTERVAL = 50

/**
 * Current `session_phases` schema/algorithm version:
 * - v1 (legacy): Host `data.turn` + synthetic `autoTurn` collision; susceptible to compaction/prune seq corruption.
 * - v2 (canonical): seq-anchored canonical Turn segments (`startSeq <= seq <= endSeq`), compaction/prune excluded.
 */
export const PHASE_SCHEMA_VERSION = 2

/** Current derived schedule index schema version (`schedule_session_meta` / `schedule_turn_index`). */
export const SCHEDULE_INDEX_SCHEMA_VERSION = 3
const SUSPECT_LONG_TURN_MS = 30 * 60_000

const SCHEDULE_SQL_CHUNK = 200
const SCHEDULE_USER_PREVIEW_MAX = 200
const SCHEDULE_REPLY_PREVIEW_MAX = 280
const SCHEDULE_FILES_MAX = 24

function truncateSchedulePreview(text, maxChars) {
  const clean = String(text == null ? '' : text)
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  const chars = Array.from(clean)
  return chars.length <= maxChars ? clean : chars.slice(0, maxChars).join('')
}

function normalizeScheduleFiles(files) {
  const list = Array.isArray(files) ? files : []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const p = String(item || '').trim()
    if (!p || seen.has(p)) continue
    seen.add(p)
    out.push(p)
    if (out.length >= SCHEDULE_FILES_MAX) break
  }
  return out
}

function normalizeUniqueSessionIds(sessionIds) {
  const seen = new Set()
  const out = []
  for (const raw of Array.isArray(sessionIds) ? sessionIds : []) {
    const id = String(raw || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

function queryAll(db, sql, params = []) {
  const stmt = db.prepare(sql)
  try {
    if (params.length > 0) stmt.bind(params)
    const rows = []
    while (stmt.step()) {
      rows.push(stmt.getAsObject())
    }
    return rows
  } finally {
    stmt.free()
  }
}

function queryOne(db, sql, params = []) {
  const rows = queryAll(db, sql, params)
  return rows.length > 0 ? rows[0] : null
}

function initSchema(db) {
  db.run(`
    CREATE TABLE IF NOT EXISTS turn_summaries (
      session_id   TEXT NOT NULL,
      seq          INTEGER NOT NULL,
      turn         INTEGER,
      answer_hash  TEXT NOT NULL,
      prompt_hash  TEXT NOT NULL,
      title_22     TEXT NOT NULL,
      summary_200  TEXT NOT NULL,
      model_id     TEXT NOT NULL DEFAULT '',
      updated_at   INTEGER NOT NULL,
      PRIMARY KEY (session_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_turn_summaries_session
      ON turn_summaries (session_id);
    CREATE INDEX IF NOT EXISTS idx_turn_summaries_lookup
      ON turn_summaries (session_id, answer_hash, prompt_hash);

    CREATE TABLE IF NOT EXISTS session_forks (
      child_session_id  TEXT PRIMARY KEY,
      parent_session_id TEXT NOT NULL,
      fork_at_seq       INTEGER,
      is_sidechat       INTEGER NOT NULL DEFAULT 0,
      created_at        INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_forks_parent
      ON session_forks (parent_session_id);

    CREATE TABLE IF NOT EXISTS search_history (
      session_id  TEXT NOT NULL,
      kind        TEXT NOT NULL,
      query       TEXT NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (session_id, kind, query)
    );
    CREATE INDEX IF NOT EXISTS idx_search_history_session
      ON search_history (session_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS search_cache (
      session_id   TEXT NOT NULL,
      query_hash   TEXT NOT NULL,
      turns_sig    TEXT NOT NULL,
      mode         TEXT NOT NULL,
      matches_json TEXT NOT NULL,
      updated_at   INTEGER NOT NULL,
      PRIMARY KEY (session_id, query_hash, turns_sig)
    );
    CREATE INDEX IF NOT EXISTS idx_search_cache_session
      ON search_cache (session_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS ai_usage_logs (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at            INTEGER NOT NULL,
      kind                  TEXT NOT NULL,
      purpose               TEXT NOT NULL DEFAULT '',
      session_id            TEXT NOT NULL DEFAULT '',
      workspace_id          TEXT NOT NULL DEFAULT '',
      seq                   INTEGER,
      turn                  INTEGER,
      provider              TEXT NOT NULL DEFAULT '',
      model                 TEXT NOT NULL DEFAULT '',
      uncached_input_tokens INTEGER,
      cache_read_tokens     INTEGER,
      output_tokens         INTEGER,
      total_tokens          INTEGER,
      duration_ms           INTEGER NOT NULL DEFAULT 0,
      status                TEXT NOT NULL DEFAULT 'ok',
      error_code            TEXT NOT NULL DEFAULT '',
      diag_category         TEXT NOT NULL DEFAULT '',
      diag_message          TEXT NOT NULL DEFAULT '',
      retried               INTEGER NOT NULL DEFAULT 0,
      attempts              INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_ai_usage_logs_time
      ON ai_usage_logs (created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_ai_usage_logs_kind_time
      ON ai_usage_logs (kind, created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS session_phases (
      session_id        TEXT NOT NULL,
      phase_id          TEXT NOT NULL,
      ordinal           INTEGER NOT NULL,
      start_turn        INTEGER NOT NULL,
      end_turn          INTEGER NOT NULL,
      start_seq         INTEGER NOT NULL,
      end_seq           INTEGER NOT NULL,
      start_answer_hash TEXT NOT NULL DEFAULT '',
      end_answer_hash   TEXT NOT NULL DEFAULT '',
      phase_type        TEXT NOT NULL DEFAULT 'implement',
      title_18          TEXT NOT NULL DEFAULT '',
      status            TEXT NOT NULL DEFAULT 'done',
      one_line_36       TEXT NOT NULL DEFAULT '',
      recap_200         TEXT NOT NULL DEFAULT '',
      title_manual      INTEGER NOT NULL DEFAULT 0,
      boundary_locked   INTEGER NOT NULL DEFAULT 0,
      frozen            INTEGER NOT NULL DEFAULT 0,
      file_count        INTEGER NOT NULL DEFAULT 0,
      added_lines       INTEGER NOT NULL DEFAULT 0,
      deleted_lines     INTEGER NOT NULL DEFAULT 0,
      rationale_json    TEXT NOT NULL DEFAULT '',
      schema_version    INTEGER NOT NULL DEFAULT 1,
      updated_at        INTEGER NOT NULL,
      PRIMARY KEY (session_id, phase_id)
    );
    CREATE INDEX IF NOT EXISTS idx_session_phases_session_ord
      ON session_phases (session_id, ordinal ASC);

    CREATE TABLE IF NOT EXISTS session_phase_rejections (
      session_id    TEXT NOT NULL,
      cut_after_seq INTEGER NOT NULL,
      created_at    INTEGER NOT NULL,
      PRIMARY KEY (session_id, cut_after_seq)
    );

    CREATE TABLE IF NOT EXISTS schedule_session_meta (
      session_id      TEXT PRIMARY KEY,
      workspace_key   TEXT NOT NULL DEFAULT '',
      as_of_seq       INTEGER NOT NULL DEFAULT 0,
      turn_count      INTEGER NOT NULL DEFAULT 0,
      min_ts          INTEGER NOT NULL DEFAULT 0,
      max_ts          INTEGER NOT NULL DEFAULT 0,
      opening_prompt  TEXT NOT NULL DEFAULT '',
      has_in_flight   INTEGER NOT NULL DEFAULT 0,
      schema_version  INTEGER NOT NULL DEFAULT 3,
      updated_at      INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS schedule_turn_index (
      session_id     TEXT NOT NULL,
      seq            INTEGER NOT NULL,
      start_seq      INTEGER NOT NULL,
      end_seq        INTEGER NOT NULL,
      turn           INTEGER NOT NULL,
      start_ts       INTEGER NOT NULL,
      end_ts         INTEGER NOT NULL,
      trigger_kind   TEXT NOT NULL DEFAULT 'human',
      user_preview   TEXT NOT NULL DEFAULT '',
      reply_preview  TEXT NOT NULL DEFAULT '',
      file_count     INTEGER NOT NULL DEFAULT 0,
      files_json     TEXT NOT NULL DEFAULT '[]',
      is_in_flight   INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_schedule_turn_window
      ON schedule_turn_index (start_ts, end_ts);
    CREATE INDEX IF NOT EXISTS idx_schedule_turn_start_ts
      ON schedule_turn_index (start_ts, start_seq);
    CREATE INDEX IF NOT EXISTS idx_schedule_turn_sid_seq
      ON schedule_turn_index (session_id, start_seq DESC, seq DESC);
  `)
  // Safe online migrations for legacy DBs created before rationale_json / schema_version existed.
  const cols = queryAll(db, 'PRAGMA table_info(session_phases)')
  if (cols.length > 0 && !cols.some((c) => String(c.name || '') === 'rationale_json')) {
    db.run("ALTER TABLE session_phases ADD COLUMN rationale_json TEXT NOT NULL DEFAULT ''")
  }
  if (cols.length > 0 && !cols.some((c) => String(c.name || '') === 'schema_version')) {
    db.run('ALTER TABLE session_phases ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1')
  }
  const schedTurnCols = queryAll(db, 'PRAGMA table_info(schedule_turn_index)')
  if (schedTurnCols.length > 0 && !schedTurnCols.some((c) => String(c.name || '') === 'trigger_kind')) {
    db.run("ALTER TABLE schedule_turn_index ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT 'human'")
  }
  const schedMetaCols = queryAll(db, 'PRAGMA table_info(schedule_session_meta)')
  if (schedMetaCols.length > 0 && !schedMetaCols.some((c) => String(c.name || '') === 'opening_prompt')) {
    db.run("ALTER TABLE schedule_session_meta ADD COLUMN opening_prompt TEXT NOT NULL DEFAULT ''")
  }
  // Upgrade v1 -> v2 (backfill opening_prompt) and v2 -> v3 selectively:
  // normal sessions advance to v3 with zero IPC re-scan, while sessions containing a
  // >30-min single turn stay at v2 so the fixed turn-extractor re-scans them automatically.
  const legacySchedRow = queryOne(db, 'SELECT COUNT(*) AS cnt FROM schedule_session_meta WHERE schema_version < ?', [
    SCHEDULE_INDEX_SCHEMA_VERSION,
  ])
  if (Number(legacySchedRow && legacySchedRow.cnt) > 0) {
    db.run(
      `UPDATE schedule_session_meta
       SET opening_prompt = CASE
         WHEN opening_prompt <> '' THEN opening_prompt
         ELSE COALESCE(
           (SELECT user_preview FROM schedule_turn_index t
            WHERE t.session_id = schedule_session_meta.session_id
              AND t.user_preview <> '' AND t.trigger_kind = 'human'
            ORDER BY t.start_seq ASC, t.seq ASC LIMIT 1),
           (SELECT user_preview FROM schedule_turn_index t
            WHERE t.session_id = schedule_session_meta.session_id
              AND t.user_preview <> ''
            ORDER BY t.start_seq ASC, t.seq ASC LIMIT 1),
           ''
         )
       END,
       schema_version = CASE
         WHEN EXISTS (
           SELECT 1 FROM schedule_turn_index t
           WHERE t.session_id = schedule_session_meta.session_id
             AND (t.end_ts - t.start_ts) > ?
         ) THEN 2
         ELSE ?
       END
       WHERE schema_version < ?`,
      [SUSPECT_LONG_TURN_MS, SCHEDULE_INDEX_SCHEMA_VERSION, SCHEDULE_INDEX_SCHEMA_VERSION],
    )
  }
}

const MAX_USAGE_LOGS = 5000
const PHASE_TYPE_WHITELIST = Object.freeze({
  design: 'design',
  implement: 'implement',
  debug: 'debug',
  polish: 'polish',
  research: 'research',
  discuss: 'discuss',
})
const PHASE_STATUS_WHITELIST = Object.freeze({
  done: 'done',
  active: 'active',
  pivoted: 'pivoted',
})

function normalizePhaseType(raw) {
  const key = String(raw || '')
    .trim()
    .toLowerCase()
  return Object.hasOwn(PHASE_TYPE_WHITELIST, key) ? PHASE_TYPE_WHITELIST[key] : 'implement'
}

function normalizePhaseStatus(raw) {
  const key = String(raw || '')
    .trim()
    .toLowerCase()
  return Object.hasOwn(PHASE_STATUS_WHITELIST, key) ? PHASE_STATUS_WHITELIST[key] : 'done'
}

function normalizePhaseRationale(raw) {
  if (!raw || typeof raw !== 'object') return null
  const cutSummary = String(raw.cutSummary || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260)
  const rawConf = String(raw.confidence || '')
    .trim()
    .toLowerCase()
  const confidence = rawConf === 'low' || rawConf === 'medium' || rawConf === 'high' ? rawConf : 'high'
  const rawSource = String(raw.source || '')
    .trim()
    .toLowerCase()
  const source = rawSource === 'manual' || rawSource === 'agent' || rawSource === 'legacy' ? rawSource : 'agent'
  const clues = Array.isArray(raw.clues)
    ? raw.clues
        .filter((c) => c && typeof c === 'object' && String(c.detail || '').trim())
        .slice(0, 12)
        .map((c) => ({
          turn: Math.max(0, Math.floor(Number(c.turn) || 0)),
          kind: String(c.kind || 'topic_shift')
            .trim()
            .toLowerCase()
            .slice(0, 40),
          detail: String(c.detail || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 200),
        }))
    : []
  const inspectedTurns = Array.isArray(raw.inspectedTurns)
    ? Array.from(new Set(raw.inspectedTurns.map((n) => Math.floor(Number(n) || 0)).filter((n) => n > 0))).sort(
        (a, b) => a - b,
      )
    : []
  const syncedFrom = typeof raw.syncedFrom === 'string' ? raw.syncedFrom.trim().slice(0, 128) : ''
  if (!cutSummary && clues.length === 0 && inspectedTurns.length === 0 && source !== 'manual' && !syncedFrom)
    return null
  return syncedFrom
    ? { source, cutSummary, confidence, clues, inspectedTurns, syncedFrom }
    : { source, cutSummary, confidence, clues, inspectedTurns }
}

function serializePhaseRationale(raw) {
  const norm = normalizePhaseRationale(raw)
  if (!norm) return ''
  try {
    return JSON.stringify(norm)
  } catch {
    return ''
  }
}

function parsePhaseRationale(rawJson) {
  const s = typeof rawJson === 'string' ? rawJson.trim() : ''
  if (!s) return null
  try {
    return normalizePhaseRationale(JSON.parse(s))
  } catch {
    return null
  }
}

function mapPhaseRow(row, { loaded = true, inherited = false } = {}) {
  return {
    phaseId: String(row.phase_id || ''),
    ordinal: Math.max(1, Number(row.ordinal) || 1),
    startTurn: Math.max(1, Number(row.start_turn) || 1),
    endTurn: Math.max(1, Number(row.end_turn) || 1),
    startSeq: Math.max(0, Number(row.start_seq) || 0),
    endSeq: Math.max(0, Number(row.end_seq) || 0),
    startAnswerHash: String(row.start_answer_hash || ''),
    endAnswerHash: String(row.end_answer_hash || ''),
    phaseType: normalizePhaseType(row.phase_type),
    title18: String(row.title_18 || ''),
    status: normalizePhaseStatus(row.status),
    oneLine36: String(row.one_line_36 || ''),
    recap200: String(row.recap_200 || ''),
    titleManual: Number(row.title_manual) === 1,
    boundaryLocked: Number(row.boundary_locked) === 1,
    frozen: Number(row.frozen) === 1,
    fileCount: Math.max(0, Number(row.file_count) || 0),
    addedLines: Math.max(0, Number(row.added_lines) || 0),
    deletedLines: Math.max(0, Number(row.deleted_lines) || 0),
    rationale: parsePhaseRationale(row.rationale_json),
    schemaVersion: Math.max(1, Math.floor(Number(row.schema_version) || 1)),
    updatedAt: Number(row.updated_at) || 0,
    loaded: Boolean(loaded),
    inherited: Boolean(inherited),
  }
}

function normalizeLoadedAnchorIndex(loadedTurnAnchors) {
  if (!loadedTurnAnchors) return null
  const bySeq = new Map()
  let minSeq = Infinity
  const indexSeq = (rawSeq, hash) => {
    const seq = Number(rawSeq)
    if (!Number.isFinite(seq) || seq <= 0) return
    const s = Math.floor(seq)
    if (!bySeq.has(s) || hash) bySeq.set(s, hash)
    if (s < minSeq) minSeq = s
  }
  if (loadedTurnAnchors instanceof Map) {
    for (const [k, v] of loadedTurnAnchors.entries()) {
      const hash = typeof v === 'string' ? v : String((v && v.answerHash) || '')
      indexSeq(k, hash)
      if (v && typeof v === 'object') {
        indexSeq(v.startSeq, hash)
        indexSeq(v.endSeq, hash)
      }
    }
  } else if (Array.isArray(loadedTurnAnchors)) {
    for (const item of loadedTurnAnchors) {
      if (!item || typeof item !== 'object') continue
      const hash = String(item.answerHash || '')
      indexSeq(item.seq, hash)
      indexSeq(item.startSeq, hash)
      indexSeq(item.endSeq, hash)
    }
  }
  if (bySeq.size === 0 || !Number.isFinite(minSeq)) return null
  return { bySeq, minSeq }
}

function mapUsageRow(row) {
  return {
    id: Number(row.id) || 0,
    createdAt: Number(row.created_at) || 0,
    kind: String(row.kind || ''),
    purpose: String(row.purpose || ''),
    sessionId: String(row.session_id || ''),
    workspaceId: String(row.workspace_id || ''),
    seq: nullableInt(row.seq),
    turn: nullableInt(row.turn),
    provider: String(row.provider || ''),
    model: String(row.model || ''),
    uncachedInputTokens: nullableInt(row.uncached_input_tokens),
    cacheReadTokens: nullableInt(row.cache_read_tokens),
    outputTokens: nullableInt(row.output_tokens),
    totalTokens: nullableInt(row.total_tokens),
    durationMs: Math.max(0, Number(row.duration_ms) || 0),
    status: String(row.status || 'ok'),
    errorCode: String(row.error_code || ''),
    diagCategory: String(row.diag_category || ''),
    diagMessage: String(row.diag_message || ''),
    retried: Number(row.retried) === 1,
    attempts: Math.max(1, Number(row.attempts) || 1),
  }
}

function nullableInt(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? Math.floor(num) : null
}

function mapSummaryRow(row, requestedSeq, inheritedFrom) {
  return {
    seq: requestedSeq,
    sourceSeq: Number(row.seq) || 0,
    turn: nullableInt(row.turn),
    answerHash: String(row.answer_hash || ''),
    promptHash: String(row.prompt_hash || ''),
    title22: String(row.title_22 || ''),
    summary200: String(row.summary_200 || ''),
    modelId: String(row.model_id || ''),
    updatedAt: Number(row.updated_at) || 0,
    inheritedFrom: inheritedFrom || null,
  }
}

export function createAiTurnSummaryStore(deps = {}) {
  const fallbackBaseDir = deps.baseDir ? async () => String(deps.baseDir) : null
  const resolveSummaryDir =
    typeof deps.getSummaryDir === 'function' ? deps.getSummaryDir : fallbackBaseDir || summaryDir
  const resolveUsageDir =
    typeof deps.getUsageDir === 'function'
      ? deps.getUsageDir
      : deps.dataDir
        ? async () => String(deps.dataDir)
        : resolveSummaryDir
  const loadSqlModule = typeof deps.sqlLoader === 'function' ? deps.sqlLoader : loadSqlJs
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}

  let sqlEngine = null
  let sqlEnginePromise = null
  let db = null
  let dbPath = ''
  let initPromise = null
  let usageDb = null
  let usageDbPath = ''
  let usageInitPromise = null
  let usageDirty = false
  let usageFlushTimer = null
  let usageInsertCount = 0
  let closed = false
  let writeSeq = 0
  let writeChain = Promise.resolve()
  let usageWriteChain = Promise.resolve()

  async function ensureSqlEngine() {
    if (sqlEngine) return sqlEngine
    if (!sqlEnginePromise) {
      sqlEnginePromise = (async () => {
        const initSqlJs = await loadSqlModule()
        if (typeof initSqlJs !== 'function') {
          throw new Error('sql.js 初始化器不可用')
        }
        const wasmDir = resolveSqlWasmDir()
        sqlEngine = await initSqlJs(wasmDir ? { locateFile: (file) => path.join(wasmDir, file) } : undefined)
        return sqlEngine
      })().catch((error) => {
        sqlEnginePromise = null
        throw error
      })
    }
    return sqlEnginePromise
  }

  async function atomicWriteDb(database, filePath) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true })
    const bytes = Buffer.from(database.export())
    writeSeq += 1
    const tempPath = `${filePath}.tmp.${process.pid}.${writeSeq}.${crypto.randomUUID().slice(0, 8)}`
    await fsp.writeFile(tempPath, bytes)
    let lastError = null
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await fsp.rename(tempPath, filePath)
        return
      } catch (error) {
        lastError = error
        const code = error && error.code
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 25 * Math.pow(2, attempt)))
          continue
        }
        break
      }
    }
    await fsp.unlink(tempPath).catch(() => {})
    if (lastError) throw lastError
  }

  async function openDatabase(SQL, filePath) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true })
    let existing = null
    try {
      existing = await fsp.readFile(filePath)
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }

    if (existing && existing.length > 0) {
      let handle = null
      try {
        handle = new SQL.Database(existing)
        const check = queryOne(handle, 'PRAGMA quick_check')
        const checkVal = check ? Object.values(check)[0] : ''
        if (String(checkVal).toLowerCase() !== 'ok') {
          throw new Error(`quick_check failed: ${checkVal}`)
        }
        initSchema(handle)
        return handle
      } catch (error) {
        if (handle) {
          try {
            handle.close()
          } catch {
            /* ignore close failure */
          }
        }
        const backup = `${filePath}.corrupt.${now()}`
        await fsp.rename(filePath, backup).catch(() => {})
        onLog({
          event: 'turn-summary-db-corrupt-rebuilt',
          backup,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }

    const fresh = new SQL.Database()
    initSchema(fresh)
    await atomicWriteDb(fresh, filePath)
    return fresh
  }

  async function ensureReady() {
    if (closed) throw new Error('AiTurnSummaryStore 已关闭')
    if (db) return db
    if (initPromise) return initPromise
    initPromise = (async () => {
      const SQL = await ensureSqlEngine()
      const dir = await resolveSummaryDir()
      dbPath = path.join(dir, DB_FILENAME)
      db = await openDatabase(SQL, dbPath)
      return db
    })()
    try {
      return await initPromise
    } catch (error) {
      initPromise = null
      throw error
    }
  }

  async function ensureUsageReady() {
    if (closed) throw new Error('AiTurnSummaryStore 已关闭')
    if (usageDb) return usageDb
    if (usageInitPromise) return usageInitPromise
    usageInitPromise = (async () => {
      const SQL = await ensureSqlEngine()
      const dir = await resolveUsageDir()
      usageDbPath = path.join(dir, USAGE_DB_FILENAME)
      usageDb = await openDatabase(SQL, usageDbPath)
      return usageDb
    })()
    try {
      return await usageInitPromise
    } catch (error) {
      usageInitPromise = null
      throw error
    }
  }

  let writeVersion = 0

  function runSerializedWrite(task) {
    const wrapped = async () => {
      const res = await task()
      writeVersion += 1
      return res
    }
    const next = writeChain.then(wrapped, wrapped)
    writeChain = next.catch(() => {})
    return next
  }

  function getWriteVersion() {
    return writeVersion
  }

  function runSerializedUsageWrite(task) {
    const next = usageWriteChain.then(task, task)
    usageWriteChain = next.catch(() => {})
    return next
  }

  async function flushUsageDbNow() {
    if (usageFlushTimer) {
      clearTimeout(usageFlushTimer)
      usageFlushTimer = null
    }
    if (!usageDirty || !usageDb || !usageDbPath) return
    await runSerializedUsageWrite(async () => {
      if (!usageDirty || !usageDb || !usageDbPath) return
      await atomicWriteDb(usageDb, usageDbPath)
      usageDirty = false
    })
  }

  function scheduleUsageFlush() {
    if (usageFlushTimer || closed) return
    usageFlushTimer = setTimeout(() => {
      usageFlushTimer = null
      flushUsageDbNow().catch(() => {})
    }, USAGE_FLUSH_DELAY_MS)
    if (usageFlushTimer && typeof usageFlushTimer.unref === 'function') usageFlushTimer.unref()
  }

  function readLineageSync(handle, sessionId, maxDepth = DEFAULT_MAX_LINEAGE_DEPTH) {
    const sid = String(sessionId || '').trim()
    if (!sid) return []
    const limit = Math.max(1, Math.min(64, Math.floor(Number(maxDepth) || DEFAULT_MAX_LINEAGE_DEPTH)))
    const visited = new Set([sid])
    const chain = [{ sessionId: sid, cutSeq: null }]
    let currentId = sid
    let runningCut = null
    for (let depth = 0; depth < limit; depth += 1) {
      const row = queryOne(
        handle,
        'SELECT parent_session_id, fork_at_seq FROM session_forks WHERE child_session_id = ?',
        [currentId],
      )
      if (!row || !row.parent_session_id) break
      const parentId = String(row.parent_session_id).trim()
      if (!parentId || visited.has(parentId)) break
      const hopCut = nullableInt(row.fork_at_seq)
      if (hopCut !== null && hopCut > 0) {
        runningCut = runningCut === null ? hopCut : Math.min(runningCut, hopCut)
      }
      visited.add(parentId)
      chain.push({ sessionId: parentId, cutSeq: runningCut })
      currentId = parentId
    }
    return chain
  }

  async function getDbPath() {
    const dir = await resolveSummaryDir()
    return path.join(dir, DB_FILENAME)
  }

  async function getLineage(sessionId, maxDepth = DEFAULT_MAX_LINEAGE_DEPTH) {
    const handle = await ensureReady()
    return readLineageSync(handle, sessionId, maxDepth)
  }

  async function getForkInfo(childSessionId) {
    const sid = String(childSessionId || '').trim()
    if (!sid) return null
    const handle = await ensureReady()
    const row = queryOne(
      handle,
      'SELECT child_session_id, parent_session_id, fork_at_seq, is_sidechat, created_at FROM session_forks WHERE child_session_id = ?',
      [sid],
    )
    if (!row) return null
    return {
      childSessionId: String(row.child_session_id || ''),
      parentSessionId: String(row.parent_session_id || ''),
      forkAtSeq: nullableInt(row.fork_at_seq),
      isSidechat: Number(row.is_sidechat) === 1,
      createdAt: Number(row.created_at) || 0,
    }
  }

  async function recordFork({ childSessionId, parentSessionId, forkAtSeq = null, isSidechat = false }) {
    const child = String(childSessionId || '').trim()
    const parent = String(parentSessionId || '').trim()
    if (!child || !parent || child === parent) return
    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      handle.run(
        `INSERT INTO session_forks (child_session_id, parent_session_id, fork_at_seq, is_sidechat, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(child_session_id) DO UPDATE SET
           parent_session_id = excluded.parent_session_id,
           fork_at_seq = excluded.fork_at_seq,
           is_sidechat = excluded.is_sidechat`,
        [child, parent, nullableInt(forkAtSeq), isSidechat ? 1 : 0, now()],
      )
      await atomicWriteDb(handle, dbPath)
    })
  }

  async function upsertSummary({ sessionId, seq, turn = null, answerHash, promptHash, title22, summary200, modelId }) {
    const sid = String(sessionId || '').trim()
    const seqNum = nullableInt(seq)
    const aHash = String(answerHash || '').trim()
    const pHash = String(promptHash || '').trim()
    if (!sid || seqNum === null || seqNum <= 0 || !aHash || !pHash) return
    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      handle.run(
        `INSERT INTO turn_summaries (
           session_id, seq, turn, answer_hash, prompt_hash, title_22, summary_200, model_id, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, seq) DO UPDATE SET
           turn = excluded.turn,
           answer_hash = excluded.answer_hash,
           prompt_hash = excluded.prompt_hash,
           title_22 = excluded.title_22,
           summary_200 = excluded.summary_200,
           model_id = excluded.model_id,
           updated_at = excluded.updated_at`,
        [
          sid,
          seqNum,
          nullableInt(turn),
          aHash,
          pHash,
          String(title22 || ''),
          String(summary200 || ''),
          String(modelId || ''),
          now(),
        ],
      )
      await atomicWriteDb(handle, dbPath)
    })
  }

  /**
   * Pick best matching ancestor row: prefer rows within `cutSeq`, then exact `seq`
   * match, then newest `updated_at`.
   */
  function pickBestAncestorRow(rows, requestedSeq, cutSeq) {
    if (!rows || rows.length === 0) return null
    let best = null
    let bestRank = -1
    for (const row of rows) {
      const rowSeq = Number(row.seq) || 0
      const withinCut = cutSeq === null || cutSeq <= 0 || rowSeq <= cutSeq
      const exactSeq = rowSeq === requestedSeq
      const rank = (withinCut ? 4 : 0) + (exactSeq ? 2 : 0)
      if (
        !best ||
        rank > bestRank ||
        (rank === bestRank && (Number(row.updated_at) || 0) > (Number(best.updated_at) || 0))
      ) {
        best = row
        bestRank = rank
      }
    }
    return best
  }

  async function getSummaries({ sessionId, items, promptHash, allowAnyPromptHash = false }) {
    const sid = String(sessionId || '').trim()
    const pHash = String(promptHash || '').trim()
    const list = Array.isArray(items) ? items : []
    const hits = new Map()
    if (!sid || (!pHash && !allowAnyPromptHash) || list.length === 0) return hits

    const normalizedItems = []
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue
      const seqNum = nullableInt(raw.seq)
      const aHash = String(raw.answerHash || '').trim()
      if (seqNum === null || seqNum <= 0 || !aHash) continue
      normalizedItems.push({ seq: seqNum, answerHash: aHash })
    }
    if (normalizedItems.length === 0) return hits

    const handle = await ensureReady()

    function querySessionRows(targetSid, exactPromptHash) {
      if (exactPromptHash) {
        return queryAll(
          handle,
          'SELECT seq, turn, answer_hash, prompt_hash, title_22, summary_200, model_id, updated_at FROM turn_summaries WHERE session_id = ? AND prompt_hash = ?',
          [targetSid, exactPromptHash],
        )
      }
      return queryAll(
        handle,
        'SELECT seq, turn, answer_hash, prompt_hash, title_22, summary_200, model_id, updated_at FROM turn_summaries WHERE session_id = ? ORDER BY updated_at DESC',
        [targetSid],
      )
    }

    function resolvePass(pendingItems, exactPromptHash) {
      if (pendingItems.length === 0) return []
      // Step 1: exact (session_id, seq, answer_hash[, prompt_hash]) lookup on current session.
      const currentRows = querySessionRows(sid, exactPromptHash)
      const currentBySeq = new Map()
      for (const row of currentRows) {
        const s = Number(row.seq)
        if (!currentBySeq.has(s)) currentBySeq.set(s, row)
      }

      const misses = []
      for (const item of pendingItems) {
        const direct = currentBySeq.get(item.seq)
        if (direct && String(direct.answer_hash) === item.answerHash) {
          hits.set(item.seq, mapSummaryRow(direct, item.seq, null))
        } else {
          misses.push(item)
        }
      }
      if (misses.length === 0) return []

      // Step 2: walk ancestor fork lineage nearest-first using answer_hash as anchor.
      const lineage = readLineageSync(handle, sid)
      if (lineage.length <= 1) return misses

      const remaining = new Map(misses.map((item) => [item.seq, item]))
      for (let i = 1; i < lineage.length && remaining.size > 0; i += 1) {
        const ancestor = lineage[i]
        const ancRows = querySessionRows(ancestor.sessionId, exactPromptHash)
        if (ancRows.length === 0) continue
        const byHash = new Map()
        for (const row of ancRows) {
          const key = String(row.answer_hash || '')
          if (!byHash.has(key)) byHash.set(key, [])
          byHash.get(key).push(row)
        }
        for (const [reqSeq, item] of Array.from(remaining.entries())) {
          const candidates = byHash.get(item.answerHash)
          if (!candidates || candidates.length === 0) continue
          const chosen = pickBestAncestorRow(candidates, reqSeq, ancestor.cutSeq)
          if (chosen) {
            hits.set(reqSeq, mapSummaryRow(chosen, reqSeq, ancestor.sessionId))
            remaining.delete(reqSeq)
          }
        }
      }
      return Array.from(remaining.values())
    }

    let misses = pHash ? resolvePass(normalizedItems, pHash) : normalizedItems
    if (allowAnyPromptHash && misses.length > 0) {
      resolvePass(misses, '')
    }

    return hits
  }

  function readSearchHistorySync(handle, sessionId, limit = 20) {
    const sid = String(sessionId || '').trim()
    if (!sid) return []
    const cap = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)))
    const rows = queryAll(
      handle,
      'SELECT kind, query, updated_at FROM search_history WHERE session_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?',
      [sid, cap],
    )
    return rows.map((row) => ({
      kind: String(row.kind || 'keyword') === 'ai' ? 'ai' : 'keyword',
      query: String(row.query || ''),
      updatedAt: Number(row.updated_at) || 0,
    }))
  }

  async function listSearchHistory(sessionId, limit = 20) {
    const sid = String(sessionId || '').trim()
    if (!sid) return []
    const handle = await ensureReady()
    return readSearchHistorySync(handle, sid, limit)
  }

  async function recordSearchHistory({ sessionId, kind = 'keyword', query, maxPerSession = 20 } = {}) {
    const sid = String(sessionId || '').trim()
    const cleanQuery = Array.from(
      String(query == null ? '' : query)
        .replace(/\r\n?/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    )
      .slice(0, 240)
      .join('')
    const normalizedKind = kind === 'ai' ? 'ai' : 'keyword'
    if (!sid || !cleanQuery) return []
    const cap = Math.max(1, Math.min(50, Math.floor(Number(maxPerSession) || 20)))
    return runSerializedWrite(async () => {
      const handle = await ensureReady()
      handle.run(
        `INSERT INTO search_history (session_id, kind, query, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, kind, query) DO UPDATE SET
           updated_at = excluded.updated_at`,
        [sid, normalizedKind, cleanQuery, now()],
      )
      handle.run(
        `DELETE FROM search_history
         WHERE session_id = ?
           AND rowid NOT IN (
             SELECT rowid FROM search_history
             WHERE session_id = ?
             ORDER BY updated_at DESC, rowid DESC
             LIMIT ?
           )`,
        [sid, sid, cap],
      )
      await atomicWriteDb(handle, dbPath)
      return readSearchHistorySync(handle, sid, cap)
    })
  }

  async function clearSearchHistory(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return
    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      handle.run('DELETE FROM search_history WHERE session_id = ?', [sid])
      await atomicWriteDb(handle, dbPath)
    })
  }

  async function getCachedSearch({ sessionId, queryHash, turnsSig } = {}) {
    const sid = String(sessionId || '').trim()
    const qHash = String(queryHash || '').trim()
    const tSig = String(turnsSig || '').trim()
    if (!sid || !qHash || !tSig) return null
    const handle = await ensureReady()
    const row = queryOne(
      handle,
      'SELECT mode, matches_json, updated_at FROM search_cache WHERE session_id = ? AND query_hash = ? AND turns_sig = ?',
      [sid, qHash, tSig],
    )
    if (!row) return null
    let matches = []
    try {
      const parsed = JSON.parse(String(row.matches_json || '[]'))
      if (Array.isArray(parsed)) matches = parsed
    } catch {
      return null
    }
    return {
      mode: String(row.mode || ''),
      matches,
      updatedAt: Number(row.updated_at) || 0,
    }
  }

  async function upsertCachedSearch({
    sessionId,
    queryHash,
    turnsSig,
    mode = '',
    matches = [],
    maxPerSession = 50,
  } = {}) {
    const sid = String(sessionId || '').trim()
    const qHash = String(queryHash || '').trim()
    const tSig = String(turnsSig || '').trim()
    if (!sid || !qHash || !tSig) return
    const cap = Math.max(1, Math.min(200, Math.floor(Number(maxPerSession) || 50)))
    const matchesJson = JSON.stringify(Array.isArray(matches) ? matches : [])
    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      handle.run(
        `INSERT INTO search_cache (session_id, query_hash, turns_sig, mode, matches_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, query_hash, turns_sig) DO UPDATE SET
           mode = excluded.mode,
           matches_json = excluded.matches_json,
           updated_at = excluded.updated_at`,
        [sid, qHash, tSig, String(mode || ''), matchesJson, now()],
      )
      handle.run(
        `DELETE FROM search_cache
         WHERE session_id = ?
           AND rowid NOT IN (
             SELECT rowid FROM search_cache
             WHERE session_id = ?
             ORDER BY updated_at DESC, rowid DESC
             LIMIT ?
           )`,
        [sid, sid, cap],
      )
      await atomicWriteDb(handle, dbPath)
    })
  }

  async function appendUsageLog(entry = {}) {
    if (!entry || typeof entry !== 'object') return
    const kind = String(entry.kind || entry.purpose || 'llm-stream')
      .trim()
      .slice(0, 64)
    if (!kind) return
    const usage = entry.usage && typeof entry.usage === 'object' ? entry.usage : entry
    const uncachedIn = nullableInt(usage.uncachedInputTokens)
    const cacheRead = nullableInt(usage.cacheReadTokens)
    const outTok = nullableInt(usage.outputTokens)
    const totTok = nullableInt(usage.totalTokens)
    const createdAt =
      Number.isFinite(Number(entry.createdAt)) && Number(entry.createdAt) > 0
        ? Math.floor(Number(entry.createdAt))
        : now()
    const durationMs = Math.max(0, Math.floor(Number(entry.durationMs) || 0))
    const status = String(entry.status || 'ok')
      .trim()
      .slice(0, 32)
    const retried = entry.retried ? 1 : 0
    const attempts = Math.max(1, Math.min(10, Math.floor(Number(entry.attempts) || (retried ? 2 : 1))))

    await runSerializedUsageWrite(async () => {
      const handle = await ensureUsageReady()
      handle.run(
        `INSERT INTO ai_usage_logs (
           created_at, kind, purpose, session_id, workspace_id, seq, turn,
           provider, model, uncached_input_tokens, cache_read_tokens, output_tokens, total_tokens,
           duration_ms, status, error_code, diag_category, diag_message, retried, attempts
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          createdAt,
          kind,
          String(entry.purpose || '')
            .trim()
            .slice(0, 64),
          String(entry.sessionId || '')
            .trim()
            .slice(0, 128),
          String(entry.workspaceId || '')
            .trim()
            .slice(0, 128),
          nullableInt(entry.seq),
          nullableInt(entry.turn),
          String(entry.provider || '')
            .trim()
            .slice(0, 64),
          String(entry.model || '')
            .trim()
            .slice(0, 128),
          uncachedIn,
          cacheRead,
          outTok,
          totTok,
          durationMs,
          status,
          String(entry.errorCode || '')
            .trim()
            .slice(0, 96),
          String(entry.diagCategory || '')
            .trim()
            .slice(0, 48),
          String(entry.diagMessage || '')
            .trim()
            .slice(0, 240),
          retried,
          attempts,
        ],
      )
      usageInsertCount += 1
      if (usageInsertCount % USAGE_PRUNE_INTERVAL === 0) {
        const cntRow = queryOne(handle, 'SELECT COUNT(*) AS cnt FROM ai_usage_logs')
        if (cntRow && Number(cntRow.cnt) > MAX_USAGE_LOGS) {
          handle.run(
            `DELETE FROM ai_usage_logs
             WHERE id NOT IN (
               SELECT id FROM ai_usage_logs
               ORDER BY created_at DESC, id DESC
               LIMIT ?
             )`,
            [MAX_USAGE_LOGS],
          )
        }
      }
      usageDirty = true
      scheduleUsageFlush()
    })
  }

  function escapeLikePattern(raw) {
    return String(raw || '').replace(/[\\%_]/g, (ch) => '\\' + ch)
  }

  async function listUsageLogs({ kind = '', status = '', query = '', sessionId = '', limit = 500 } = {}) {
    await usageWriteChain.catch(() => {})
    const handle = await ensureUsageReady()
    const where = []
    const params = []
    const cleanKind = String(kind || '').trim()
    if (cleanKind && cleanKind !== 'all') {
      where.push('kind = ?')
      params.push(cleanKind)
    }
    const cleanStatus = String(status || '').trim()
    if (cleanStatus === 'ok') {
      where.push("status = 'ok'")
    } else if (cleanStatus === 'error') {
      where.push("status != 'ok'")
    } else if (cleanStatus === 'retried') {
      where.push('retried = 1')
    }
    const cleanSession = String(sessionId || '').trim()
    if (cleanSession) {
      where.push('session_id = ?')
      params.push(cleanSession)
    }
    const cleanQuery = String(query || '')
      .trim()
      .slice(0, 200)
      .toLowerCase()
    if (cleanQuery) {
      const like = `%${escapeLikePattern(cleanQuery)}%`
      where.push(
        "(LOWER(model) LIKE ? ESCAPE '\\' OR LOWER(provider) LIKE ? ESCAPE '\\' OR LOWER(session_id) LIKE ? ESCAPE '\\' OR LOWER(workspace_id) LIKE ? ESCAPE '\\' OR LOWER(diag_message) LIKE ? ESCAPE '\\' OR LOWER(error_code) LIKE ? ESCAPE '\\')",
      )
      params.push(like, like, like, like, like, like)
    }
    const whereSql = where.length > 0 ? ' WHERE ' + where.join(' AND ') : ''
    const cap = Math.max(1, Math.min(2000, Math.floor(Number(limit) || 500)))

    const rows = queryAll(
      handle,
      `SELECT * FROM ai_usage_logs${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`,
      params.concat([cap]),
    ).map(mapUsageRow)

    const agg = queryOne(
      handle,
      `SELECT
         COUNT(*) AS cnt,
         SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_cnt,
         SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS err_cnt,
         SUM(CASE WHEN retried = 1 THEN 1 ELSE 0 END) AS retried_cnt,
         SUM(COALESCE(uncached_input_tokens, 0)) AS sum_in,
         SUM(COALESCE(cache_read_tokens, 0)) AS sum_cache,
         SUM(COALESCE(output_tokens, 0)) AS sum_out,
         SUM(COALESCE(total_tokens, 0)) AS sum_total,
         SUM(CASE WHEN uncached_input_tokens IS NOT NULL OR cache_read_tokens IS NOT NULL OR output_tokens IS NOT NULL OR total_tokens IS NOT NULL THEN 1 ELSE 0 END) AS token_rows,
         AVG(duration_ms) AS avg_ms
       FROM ai_usage_logs${whereSql}`,
      params,
    )

    const byKindRows = queryAll(
      handle,
      `SELECT kind, COUNT(*) AS cnt, SUM(COALESCE(total_tokens, 0)) AS sum_total
       FROM ai_usage_logs${whereSql}
       GROUP BY kind`,
      params,
    )
    const byKind = {}
    for (const item of byKindRows) {
      const k = String(item.kind || '')
      if (!k) continue
      byKind[k] = {
        count: Number(item.cnt) || 0,
        totalTokens: Number(item.sum_total) || 0,
      }
    }

    return {
      rows,
      totals: {
        count: Number(agg && agg.cnt) || 0,
        okCount: Number(agg && agg.ok_cnt) || 0,
        errorCount: Number(agg && agg.err_cnt) || 0,
        retriedCount: Number(agg && agg.retried_cnt) || 0,
        uncachedInputTokens: Number(agg && agg.sum_in) || 0,
        cacheReadTokens: Number(agg && agg.sum_cache) || 0,
        outputTokens: Number(agg && agg.sum_out) || 0,
        totalTokens: Number(agg && agg.sum_total) || 0,
        hasTokenData: Number(agg && agg.token_rows) > 0,
        avgDurationMs: agg && Number.isFinite(Number(agg.avg_ms)) ? Math.round(Number(agg.avg_ms)) : 0,
        byKind,
      },
    }
  }

  async function clearUsageLogs({ kind = '' } = {}) {
    const cleanKind = String(kind || '').trim()
    if (usageFlushTimer) {
      clearTimeout(usageFlushTimer)
      usageFlushTimer = null
    }
    await runSerializedUsageWrite(async () => {
      const handle = await ensureUsageReady()
      if (cleanKind && cleanKind !== 'all') {
        handle.run('DELETE FROM ai_usage_logs WHERE kind = ?', [cleanKind])
      } else {
        handle.run('DELETE FROM ai_usage_logs')
      }
      usageDirty = false
      await atomicWriteDb(handle, usageDbPath)
    })
  }

  /**
   * Purge all per-session disposable AI panel records (turn summaries, fork
   * lineage links, search history & search cache) for permanently deleted
   * sessions. Preserves multi-hop `session_forks` lineage for any surviving
   * promoted/forked children by re-parenting them to the nearest surviving
   * ancestor. Never touches `ai-usage-ledger.db` (`ai_usage_logs`) so global
   * token accounting remains accurate.
   */
  async function purgeSessionsData(sessionIds) {
    const ids = Array.from(
      new Set(
        (Array.isArray(sessionIds) ? sessionIds : sessionIds ? [sessionIds] : [])
          .map((id) => String(id || '').trim())
          .filter(Boolean),
      ),
    )
    if (ids.length === 0) return { purgedCount: 0 }
    const purgedSet = new Set(ids)
    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      // Re-parent surviving children whose parent is being purged to the nearest surviving ancestor.
      const allForks = queryAll(handle, 'SELECT child_session_id, parent_session_id, fork_at_seq FROM session_forks')
      const forkMap = new Map()
      for (const row of allForks) {
        const cid = String(row.child_session_id || '').trim()
        const pid = String(row.parent_session_id || '').trim()
        if (cid && pid) forkMap.set(cid, { parentId: pid, forkAtSeq: nullableInt(row.fork_at_seq) })
      }
      handle.run('BEGIN')
      try {
        for (const [cid, edge] of forkMap.entries()) {
          if (purgedSet.has(cid) || !purgedSet.has(edge.parentId)) continue
          let cursor = edge.parentId
          let minCut = edge.forkAtSeq
          const visited = new Set([cid, cursor])
          let survivingAncestor = ''
          while (cursor && forkMap.has(cursor)) {
            const hop = forkMap.get(cursor)
            if (hop.forkAtSeq !== null && hop.forkAtSeq > 0) {
              minCut = minCut === null ? hop.forkAtSeq : Math.min(minCut, hop.forkAtSeq)
            }
            if (!purgedSet.has(hop.parentId)) {
              survivingAncestor = hop.parentId
              break
            }
            if (visited.has(hop.parentId)) break
            visited.add(hop.parentId)
            cursor = hop.parentId
          }
          if (survivingAncestor) {
            handle.run('UPDATE session_forks SET parent_session_id = ?, fork_at_seq = ? WHERE child_session_id = ?', [
              survivingAncestor,
              minCut,
              cid,
            ])
          } else {
            handle.run('DELETE FROM session_forks WHERE child_session_id = ?', [cid])
          }
        }

        const CHUNK = 200
        for (let i = 0; i < ids.length; i += CHUNK) {
          const chunk = ids.slice(i, i + CHUNK)
          const placeholders = chunk.map(() => '?').join(', ')
          handle.run(`DELETE FROM turn_summaries WHERE session_id IN (${placeholders})`, chunk)
          handle.run(
            `DELETE FROM session_forks WHERE child_session_id IN (${placeholders}) OR parent_session_id IN (${placeholders})`,
            chunk.concat(chunk),
          )
          handle.run(`DELETE FROM search_history WHERE session_id IN (${placeholders})`, chunk)
          handle.run(`DELETE FROM search_cache WHERE session_id IN (${placeholders})`, chunk)
          handle.run(`DELETE FROM session_phases WHERE session_id IN (${placeholders})`, chunk)
          handle.run(`DELETE FROM session_phase_rejections WHERE session_id IN (${placeholders})`, chunk)
          handle.run(`DELETE FROM schedule_session_meta WHERE session_id IN (${placeholders})`, chunk)
          handle.run(`DELETE FROM schedule_turn_index WHERE session_id IN (${placeholders})`, chunk)
        }
        handle.run('COMMIT')
      } catch (err) {
        try {
          handle.run('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
        throw err
      }
      await atomicWriteDb(handle, dbPath)
    })
    return { purgedCount: ids.length }
  }

  /**
   * Copy per-session summaries, search history & search cache from moved/cloned
   * source sessions onto their new target session IDs, and remap `session_forks`
   * so inherited-summary lookups keep working seamlessly after moving a session.
   */
  async function migrateSessionsData({ sessionMap = null, forkRemaps = [] } = {}) {
    const pairs = []
    if (sessionMap instanceof Map) {
      for (const [oldId, newId] of sessionMap.entries()) {
        const from = String(oldId || '').trim()
        const to = String(newId || '').trim()
        if (from && to && from !== to) pairs.push([from, to])
      }
    } else if (sessionMap && typeof sessionMap === 'object') {
      for (const k of Object.keys(sessionMap)) {
        const from = String(k || '').trim()
        const to = String(sessionMap[k] || '').trim()
        if (from && to && from !== to) pairs.push([from, to])
      }
    }
    const remaps = (Array.isArray(forkRemaps) ? forkRemaps : []).filter(
      (r) => r && String(r.newChildId || '').trim() && String(r.newParentId || '').trim(),
    )
    if (pairs.length === 0 && remaps.length === 0) return { migratedCount: 0 }

    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      const ts = now()
      handle.run('BEGIN')
      try {
        for (const [fromId, toId] of pairs) {
          handle.run(
            `INSERT OR IGNORE INTO turn_summaries
               (session_id, seq, turn, answer_hash, prompt_hash, title_22, summary_200, model_id, updated_at)
             SELECT ?, seq, turn, answer_hash, prompt_hash, title_22, summary_200, model_id, updated_at
             FROM turn_summaries WHERE session_id = ?`,
            [toId, fromId],
          )
          handle.run(
            `INSERT OR IGNORE INTO search_history (session_id, kind, query, updated_at)
             SELECT ?, kind, query, updated_at FROM search_history WHERE session_id = ?`,
            [toId, fromId],
          )
          handle.run(
            `INSERT OR IGNORE INTO search_cache (session_id, query_hash, turns_sig, mode, matches_json, updated_at)
             SELECT ?, query_hash, turns_sig, mode, matches_json, updated_at
             FROM search_cache WHERE session_id = ?`,
            [toId, fromId],
          )
          handle.run(
            `INSERT OR IGNORE INTO session_phases
               (session_id, phase_id, ordinal, start_turn, end_turn, start_seq, end_seq,
                start_answer_hash, end_answer_hash, phase_type, title_18, status,
                one_line_36, recap_200, title_manual, boundary_locked, frozen,
                file_count, added_lines, deleted_lines, rationale_json, schema_version, updated_at)
             SELECT ?, phase_id, ordinal, start_turn, end_turn, start_seq, end_seq,
                    start_answer_hash, end_answer_hash, phase_type, title_18, status,
                    one_line_36, recap_200, title_manual, boundary_locked, frozen,
                    file_count, added_lines, deleted_lines, rationale_json, schema_version, updated_at
             FROM session_phases WHERE session_id = ?`,
            [toId, fromId],
          )
          handle.run(
            `INSERT OR IGNORE INTO session_phase_rejections (session_id, cut_after_seq, created_at)
             SELECT ?, cut_after_seq, created_at
             FROM session_phase_rejections WHERE session_id = ?`,
            [toId, fromId],
          )
          // Re-point any surviving child fork rows whose parent moved to `toId`.
          handle.run('UPDATE session_forks SET parent_session_id = ? WHERE parent_session_id = ?', [toId, fromId])
          // Preserve fork provenance if the moved session itself was previously forked.
          const existingFork = queryOne(
            handle,
            'SELECT parent_session_id, fork_at_seq, is_sidechat FROM session_forks WHERE child_session_id = ?',
            [fromId],
          )
          if (existingFork && existingFork.parent_session_id) {
            const mappedParent =
              pairs.find(([f]) => f === existingFork.parent_session_id)?.[1] || String(existingFork.parent_session_id)
            handle.run(
              `INSERT INTO session_forks (child_session_id, parent_session_id, fork_at_seq, is_sidechat, created_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(child_session_id) DO UPDATE SET
                 parent_session_id = excluded.parent_session_id,
                 fork_at_seq = excluded.fork_at_seq`,
              [toId, mappedParent, nullableInt(existingFork.fork_at_seq), existingFork.is_sidechat ? 1 : 0, ts],
            )
          }
        }
        for (const r of remaps) {
          const newChild = String(r.newChildId || '').trim()
          const newParent = String(r.newParentId || '').trim()
          const forkAt = nullableInt(r.forkAtSeq)
          handle.run(
            `INSERT INTO session_forks (child_session_id, parent_session_id, fork_at_seq, is_sidechat, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(child_session_id) DO UPDATE SET
               parent_session_id = excluded.parent_session_id,
               fork_at_seq = COALESCE(excluded.fork_at_seq, session_forks.fork_at_seq),
               is_sidechat = excluded.is_sidechat`,
            [newChild, newParent, forkAt, r.isSidechat === false ? 0 : 1, ts],
          )
        }
        handle.run('COMMIT')
      } catch (err) {
        try {
          handle.run('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
        throw err
      }
      await atomicWriteDb(handle, dbPath)
    })
    return { migratedCount: pairs.length + remaps.length }
  }

  async function reset() {
    // Only reset the disposable cache DB (`turn-summaries.db`); the persistent
    // usage ledger (`ai-usage-ledger.db`) is preserved across `cacheClear`.
    await runSerializedWrite(async () => {
      if (initPromise) {
        await initPromise.catch(() => {})
      }
      const prevDbPath = dbPath
      if (db) {
        try {
          db.close()
        } catch {
          /* ignore close failure */
        }
        db = null
      }
      initPromise = null
      dbPath = ''
      if (prevDbPath) {
        await fsp.unlink(prevDbPath).catch(() => {})
      }
    })
  }

  async function close() {
    if (usageFlushTimer) {
      clearTimeout(usageFlushTimer)
      usageFlushTimer = null
    }
    // Drain in-flight queued usage writes FIRST so `usageDirty` reflects every
    // fire-and-forget `appendUsageLog` call before flushing to disk.
    await usageWriteChain.catch(() => {})
    if (usageFlushTimer) {
      clearTimeout(usageFlushTimer)
      usageFlushTimer = null
    }
    await flushUsageDbNow().catch(() => {})
    closed = true
    await writeChain.catch(() => {})
    await usageWriteChain.catch(() => {})
    if (usageDirty && usageDb && usageDbPath) {
      await atomicWriteDb(usageDb, usageDbPath)
        .then(() => {
          usageDirty = false
        })
        .catch(() => {})
    }
    if (initPromise) {
      await initPromise.catch(() => {})
    }
    if (usageInitPromise) {
      await usageInitPromise.catch(() => {})
    }
    if (db) {
      try {
        db.close()
      } catch {
        /* ignore close failure */
      }
      db = null
    }
    if (usageDb) {
      try {
        usageDb.close()
      } catch {
        /* ignore close failure */
      }
      usageDb = null
    }
    initPromise = null
    usageInitPromise = null
  }

  function reindexSessionPhasesSync(handle, sid) {
    const rows = queryAll(
      handle,
      'SELECT phase_id FROM session_phases WHERE session_id = ? ORDER BY start_seq ASC, start_turn ASC, ordinal ASC',
      [sid],
    )
    rows.forEach((r, idx) => {
      handle.run('UPDATE session_phases SET ordinal = ? WHERE session_id = ? AND phase_id = ?', [
        idx + 1,
        sid,
        String(r.phase_id),
      ])
    })
  }

  function insertPhaseRowsSync(handle, sid, list, ts) {
    for (let i = 0; i < list.length; i += 1) {
      const p = list[i]
      if (!p || typeof p !== 'object') continue
      const phaseId = String(p.phaseId || p.phase_id || `ph-${p.startTurn || i + 1}-${p.endTurn || i + 1}`).trim()
      if (!phaseId) continue
      const startTurn = Math.max(1, Math.floor(Number(p.startTurn ?? p.start_turn) || 1))
      const endTurn = Math.max(startTurn, Math.floor(Number(p.endTurn ?? p.end_turn) || startTurn))
      const startSeq = Math.max(0, Math.floor(Number(p.startSeq ?? p.start_seq) || 0))
      const endSeq = Math.max(startSeq, Math.floor(Number(p.endSeq ?? p.end_seq) || startSeq))
      const ordinal = Math.max(1, Math.floor(Number(p.ordinal) || i + 1))
      const schemaVersion = Math.max(1, Math.floor(Number(p.schemaVersion ?? p.schema_version) || PHASE_SCHEMA_VERSION))
      handle.run(
        `INSERT INTO session_phases (
           session_id, phase_id, ordinal, start_turn, end_turn, start_seq, end_seq,
           start_answer_hash, end_answer_hash, phase_type, title_18, status,
           one_line_36, recap_200, title_manual, boundary_locked, frozen,
           file_count, added_lines, deleted_lines, rationale_json, schema_version, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, phase_id) DO UPDATE SET
           ordinal = excluded.ordinal,
           start_turn = excluded.start_turn,
           end_turn = excluded.end_turn,
           start_seq = excluded.start_seq,
           end_seq = excluded.end_seq,
           start_answer_hash = excluded.start_answer_hash,
           end_answer_hash = excluded.end_answer_hash,
           phase_type = excluded.phase_type,
           title_18 = excluded.title_18,
           status = excluded.status,
           one_line_36 = excluded.one_line_36,
           recap_200 = excluded.recap_200,
           title_manual = excluded.title_manual,
           boundary_locked = excluded.boundary_locked,
           frozen = excluded.frozen,
           file_count = excluded.file_count,
           added_lines = excluded.added_lines,
           deleted_lines = excluded.deleted_lines,
           rationale_json = excluded.rationale_json,
           schema_version = excluded.schema_version,
           updated_at = excluded.updated_at`,
        [
          sid,
          phaseId,
          ordinal,
          startTurn,
          endTurn,
          startSeq,
          endSeq,
          String(p.startAnswerHash ?? p.start_answer_hash ?? ''),
          String(p.endAnswerHash ?? p.end_answer_hash ?? ''),
          normalizePhaseType(p.phaseType ?? p.phase_type),
          String(p.title18 ?? p.title_18 ?? ''),
          normalizePhaseStatus(p.status),
          String(p.oneLine36 ?? p.one_line_36 ?? ''),
          String(p.recap200 ?? p.recap_200 ?? ''),
          p.titleManual || Number(p.title_manual) === 1 ? 1 : 0,
          p.boundaryLocked || Number(p.boundary_locked) === 1 ? 1 : 0,
          p.frozen === false || Number(p.frozen) === 0 ? 0 : 1,
          Math.max(0, Math.floor(Number(p.fileCount ?? p.file_count) || 0)),
          Math.max(0, Math.floor(Number(p.addedLines ?? p.added_lines) || 0)),
          Math.max(0, Math.floor(Number(p.deletedLines ?? p.deleted_lines) || 0)),
          typeof p.rationale_json === 'string' && p.rationale_json.trim()
            ? p.rationale_json
            : serializePhaseRationale(p.rationale),
          schemaVersion,
          ts,
        ],
      )
    }
  }

  function readSessionPhasesRawSync(handle, sid) {
    return queryAll(
      handle,
      'SELECT * FROM session_phases WHERE session_id = ? ORDER BY start_seq ASC, start_turn ASC, ordinal ASC',
      [sid],
    )
  }

  function readRejectedCutsSync(handle, sid) {
    const rows = queryAll(
      handle,
      'SELECT cut_after_seq FROM session_phase_rejections WHERE session_id = ? ORDER BY cut_after_seq ASC',
      [sid],
    )
    return rows.map((r) => Math.floor(Number(r.cut_after_seq) || 0)).filter((n) => n > 0)
  }

  async function getSessionPhases({ sessionId, loadedTurnAnchors = null } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) {
      return { phases: [], rejections: [], inherited: false, staleLegacyCount: 0, schemaVersion: PHASE_SCHEMA_VERSION }
    }
    const handle = await ensureReady()
    const ownRowsRaw = readSessionPhasesRawSync(handle, sid)
    const ownRows = ownRowsRaw.filter((r) => Math.max(1, Number(r.schema_version) || 1) >= PHASE_SCHEMA_VERSION)
    let staleLegacyCount = ownRowsRaw.length - ownRows.length
    const rejections = readRejectedCutsSync(handle, sid)
    const lineage = readLineageSync(handle, sid)

    // Collect closed v2+ inherited phases from ancestors strictly at/before effective fork cutSeq
    // without overlapping any seq already covered by ownRows.
    const ownMinSeq = ownRows.length > 0 ? Math.min(...ownRows.map((r) => Number(r.start_seq) || 0)) : Infinity
    const combined = []
    let inheritedAny = false
    const seenIds = new Set()
    const acceptedRanges = ownRows
      .map((r) => [Number(r.start_seq) || 0, Number(r.end_seq) || 0])
      .filter(([s, e]) => s > 0 && e > 0)

    for (let i = 1; i < lineage.length; i += 1) {
      const anc = lineage[i]
      if (!anc || !anc.sessionId) continue
      const ancRowsRaw = readSessionPhasesRawSync(handle, anc.sessionId)
      const ancRows = ancRowsRaw.filter((r) => Math.max(1, Number(r.schema_version) || 1) >= PHASE_SCHEMA_VERSION)
      if (ownRows.length === 0) staleLegacyCount += ancRowsRaw.length - ancRows.length
      for (const r of ancRows) {
        const isClosed = Number(r.frozen) === 1 || Number(r.boundary_locked) === 1
        if (!isClosed) continue
        const startSeq = Number(r.start_seq) || 0
        const endSeq = Number(r.end_seq) || 0
        if (anc.cutSeq !== null && endSeq > anc.cutSeq) continue
        if (Number.isFinite(ownMinSeq) && endSeq >= ownMinSeq) continue
        if (startSeq > 0 && endSeq > 0 && acceptedRanges.some(([s, e]) => startSeq <= e && endSeq >= s)) {
          continue
        }
        const pid = String(r.phase_id || '')
        if (!pid || seenIds.has(pid)) continue
        seenIds.add(pid)
        if (startSeq > 0 && endSeq > 0) acceptedRanges.push([startSeq, endSeq])
        inheritedAny = true
        combined.push({ row: r, inherited: true })
      }
    }
    for (const r of ownRows) {
      const pid = String(r.phase_id || '')
      if (!pid) continue
      seenIds.add(pid)
      combined.push({ row: r, inherited: false })
    }
    combined.sort(
      (a, b) =>
        (Number(a.row.start_seq) || 0) - (Number(b.row.start_seq) || 0) ||
        (Number(a.row.start_turn) || 0) - (Number(b.row.start_turn) || 0),
    )

    const anchorIdx = normalizeLoadedAnchorIndex(loadedTurnAnchors)
    const out = []
    for (const item of combined) {
      const r = item.row
      const endSeq = Number(r.end_seq) || 0
      if (!anchorIdx) {
        out.push(mapPhaseRow(r, { loaded: true, inherited: item.inherited }))
        continue
      }
      // Completely before loaded first-page window => unloaded earlier chapter header (0ms directory).
      // DSH event seqs are strictly monotonic and immutable within a session (and forks slice at
      // effective cutSeq above), so loadedTurnAnchors classifies loaded vs unloaded headers without
      // silently dropping valid v2+ chapters on mid-turn pagination hash diffs or legacy persisted hashes.
      const isLoaded = !(endSeq > 0 && endSeq < anchorIdx.minSeq)
      out.push(mapPhaseRow(r, { loaded: isLoaded, inherited: item.inherited }))
    }

    return {
      phases: out.map((p, idx) => Object.assign({}, p, { ordinal: idx + 1 })),
      rejections,
      inherited: inheritedAny,
      staleLegacyCount,
      schemaVersion: PHASE_SCHEMA_VERSION,
    }
  }

  async function replacePhasesInRange({ sessionId, fromSeq = 0, toSeq = Number.MAX_SAFE_INTEGER, phases = [] } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) return { phases: [] }
    const lo = Math.max(0, Math.floor(Number(fromSeq) || 0))
    const hi = Math.max(lo, Math.floor(Number(toSeq) || Number.MAX_SAFE_INTEGER))
    const list = Array.isArray(phases) ? phases : []

    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      const ts = now()
      handle.run('BEGIN')
      try {
        handle.run('DELETE FROM session_phases WHERE session_id = ? AND schema_version < ?', [
          sid,
          PHASE_SCHEMA_VERSION,
        ])
        handle.run('DELETE FROM session_phases WHERE session_id = ? AND end_seq >= ? AND start_seq <= ?', [sid, lo, hi])
        insertPhaseRowsSync(handle, sid, list, ts)
        reindexSessionPhasesSync(handle, sid)
        handle.run('COMMIT')
      } catch (err) {
        try {
          handle.run('ROLLBACK')
        } catch {
          /* ignore */
        }
        throw err
      }
      await atomicWriteDb(handle, dbPath)
    })
    return getSessionPhases({ sessionId: sid })
  }

  async function replacePhaseSpans({ sessionId, spans = [] } = {}) {
    const sid = String(sessionId || '').trim()
    const list = Array.isArray(spans) ? spans.filter((p) => p && typeof p === 'object') : []
    if (!sid || list.length === 0) return getSessionPhases({ sessionId: sid })

    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      const ts = now()
      handle.run('BEGIN')
      try {
        handle.run('DELETE FROM session_phases WHERE session_id = ? AND schema_version < ?', [
          sid,
          PHASE_SCHEMA_VERSION,
        ])
        for (const p of list) {
          const lo = Math.max(0, Math.floor(Number(p.startSeq ?? p.start_seq) || 0))
          const hi = Math.max(lo, Math.floor(Number(p.endSeq ?? p.end_seq) || 0))
          if (hi > 0) {
            handle.run('DELETE FROM session_phases WHERE session_id = ? AND end_seq >= ? AND start_seq <= ?', [
              sid,
              lo,
              hi,
            ])
          } else if (p.phaseId || p.phase_id) {
            handle.run('DELETE FROM session_phases WHERE session_id = ? AND phase_id = ?', [
              sid,
              String(p.phaseId || p.phase_id),
            ])
          }
        }
        insertPhaseRowsSync(handle, sid, list, ts)
        reindexSessionPhasesSync(handle, sid)
        handle.run('COMMIT')
      } catch (err) {
        try {
          handle.run('ROLLBACK')
        } catch {
          /* ignore */
        }
        throw err
      }
      await atomicWriteDb(handle, dbPath)
    })
    return getSessionPhases({ sessionId: sid })
  }

  async function saveManualPhases({ sessionId, phases = [], preserveUnloadedBeforeSeq = 0 } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) return { phases: [] }
    const cutoff = Math.max(0, Math.floor(Number(preserveUnloadedBeforeSeq) || 0))
    const list = (Array.isArray(phases) ? phases : []).filter((p) => !p || !p.inherited)

    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      const ts = now()
      handle.run('BEGIN')
      try {
        handle.run('DELETE FROM session_phases WHERE session_id = ? AND schema_version < ?', [
          sid,
          PHASE_SCHEMA_VERSION,
        ])
        if (cutoff > 0) {
          handle.run('DELETE FROM session_phases WHERE session_id = ? AND end_seq >= ?', [sid, cutoff])
        } else {
          handle.run('DELETE FROM session_phases WHERE session_id = ?', [sid])
        }
        const filtered = cutoff > 0 ? list.filter((p) => Number(p && (p.endSeq ?? p.end_seq)) >= cutoff) : list
        insertPhaseRowsSync(handle, sid, filtered, ts)
        reindexSessionPhasesSync(handle, sid)
        handle.run('COMMIT')
      } catch (err) {
        try {
          handle.run('ROLLBACK')
        } catch {
          /* ignore */
        }
        throw err
      }
      await atomicWriteDb(handle, dbPath)
    })
    return getSessionPhases({ sessionId: sid })
  }

  async function listRejectedCuts(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return []
    const handle = await ensureReady()
    return readRejectedCutsSync(handle, sid)
  }

  async function recordRejectedCut({ sessionId, cutAfterSeq } = {}) {
    const sid = String(sessionId || '').trim()
    const seq = Math.floor(Number(cutAfterSeq) || 0)
    if (!sid || seq <= 0) return { recorded: false }
    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      handle.run(
        `INSERT OR IGNORE INTO session_phase_rejections (session_id, cut_after_seq, created_at)
         VALUES (?, ?, ?)`,
        [sid, seq, now()],
      )
      await atomicWriteDb(handle, dbPath)
    })
    return { recorded: true }
  }

  async function getScheduleSessionMetas(sessionIds) {
    const ids = normalizeUniqueSessionIds(sessionIds)
    const out = new Map()
    if (ids.length === 0) return out
    const handle = await ensureReady()
    for (let i = 0; i < ids.length; i += SCHEDULE_SQL_CHUNK) {
      const chunk = ids.slice(i, i + SCHEDULE_SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = queryAll(
        handle,
        `SELECT session_id, workspace_key, as_of_seq, turn_count, min_ts, max_ts, opening_prompt, has_in_flight, schema_version, updated_at
         FROM schedule_session_meta
         WHERE session_id IN (${placeholders})`,
        chunk,
      )
      for (const r of rows) {
        const sid = String(r.session_id || '')
        if (!sid) continue
        out.set(sid, {
          sessionId: sid,
          workspaceKey: String(r.workspace_key || ''),
          asOfSeq: Math.max(0, Math.floor(Number(r.as_of_seq) || 0)),
          turnCount: Math.max(0, Math.floor(Number(r.turn_count) || 0)),
          minTs: Math.max(0, Math.floor(Number(r.min_ts) || 0)),
          maxTs: Math.max(0, Math.floor(Number(r.max_ts) || 0)),
          openingPrompt: String(r.opening_prompt || ''),
          hasInFlight: Number(r.has_in_flight) === 1,
          schemaVersion: Math.max(1, Math.floor(Number(r.schema_version) || 1)),
          updatedAt: Math.max(0, Math.floor(Number(r.updated_at) || 0)),
        })
      }
    }
    return out
  }

  async function getScheduleSessionLastTurns(sessionIds) {
    const ids = normalizeUniqueSessionIds(sessionIds)
    const out = new Map()
    if (ids.length === 0) return out
    const handle = await ensureReady()
    for (let i = 0; i < ids.length; i += SCHEDULE_SQL_CHUNK) {
      const chunk = ids.slice(i, i + SCHEDULE_SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = queryAll(
        handle,
        `SELECT t.session_id, t.turn, t.start_seq, t.end_seq
         FROM schedule_turn_index t
         INNER JOIN (
           SELECT session_id, MAX(start_seq) AS max_start_seq
           FROM schedule_turn_index
           WHERE session_id IN (${placeholders})
           GROUP BY session_id
         ) latest ON latest.session_id = t.session_id AND latest.max_start_seq = t.start_seq
         ORDER BY t.session_id ASC, t.seq DESC`,
        chunk,
      )
      for (const r of rows) {
        const sid = String(r.session_id || '')
        if (!sid || out.has(sid)) continue
        out.set(sid, {
          turn: Math.max(1, Math.floor(Number(r.turn) || 1)),
          startSeq: Math.max(0, Math.floor(Number(r.start_seq) || 0)),
          endSeq: Math.max(0, Math.floor(Number(r.end_seq) || 0)),
        })
      }
    }
    return out
  }

  function extractOpeningPrompt(prepared) {
    let firstAny = ''
    for (const row of prepared) {
      if (!row.userPreview) continue
      if (!firstAny) firstAny = row.userPreview
      if (row.triggerKind === 'human') return row.userPreview
    }
    return firstAny
  }

  function prepareScheduleSessionWrite({
    sessionId,
    workspaceKey = '',
    asOfSeq = 0,
    hasInFlight = false,
    turns = [],
  } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) return null
    const list = Array.isArray(turns) ? turns.filter((t) => t && typeof t === 'object') : []
    const wsKey = String(workspaceKey || '')
    const seqVal = Math.max(0, Math.floor(Number(asOfSeq) || 0))
    let minTs = 0
    let maxTs = 0
    let anyInFlight = hasInFlight === true

    const prepared = []
    for (let i = 0; i < list.length; i += 1) {
      const t = list[i]
      const startSeq = Math.max(0, Math.floor(Number(t.startSeq ?? t.start_seq ?? t.seq) || 0))
      const seq = Math.max(startSeq, Math.floor(Number(t.seq ?? t.replySeq ?? t.endSeq ?? startSeq) || 0))
      const endSeq = Math.max(seq, Math.floor(Number(t.endSeq ?? t.end_seq ?? seq) || 0))
      const turn = Math.max(1, Math.floor(Number(t.turn) || i + 1))
      const startTs = Math.max(0, Math.floor(Number(t.startTs ?? t.start_ts ?? t.ts) || 0))
      const endTs = Math.max(startTs, Math.floor(Number(t.endTs ?? t.end_ts ?? startTs) || 0))
      if (startTs > 0 && (minTs === 0 || startTs < minTs)) minTs = startTs
      if (endTs > maxTs) maxTs = endTs
      const inFlight = Boolean(t.isInFlight ?? t.is_in_flight)
      if (inFlight) anyInFlight = true
      const files = normalizeScheduleFiles(t.files)
      const fileCount = Math.max(Math.floor(Number(t.fileCount ?? t.file_count) || 0), files.length)
      const triggerKind =
        String(t.triggerKind ?? t.trigger_kind ?? 'human')
          .trim()
          .toLowerCase() || 'human'
      prepared.push({
        seq,
        startSeq,
        endSeq,
        turn,
        startTs,
        endTs,
        triggerKind,
        userPreview: truncateSchedulePreview(
          t.userPreview ?? t.user_preview ?? t.userText ?? '',
          SCHEDULE_USER_PREVIEW_MAX,
        ),
        replyPreview: truncateSchedulePreview(
          t.replyPreview ?? t.reply_preview ?? t.fullText ?? '',
          SCHEDULE_REPLY_PREVIEW_MAX,
        ),
        fileCount,
        filesJson: JSON.stringify(files),
        isInFlight: inFlight ? 1 : 0,
      })
    }
    const openingPrompt = extractOpeningPrompt(prepared)
    return { sid, wsKey, seqVal, minTs, maxTs, openingPrompt, anyInFlight, prepared }
  }

  function writePreparedScheduleItemSync(handle, item, ts) {
    handle.run('DELETE FROM schedule_turn_index WHERE session_id = ?', [item.sid])
    for (const row of item.prepared) {
      handle.run(
        `INSERT OR REPLACE INTO schedule_turn_index (
           session_id, seq, start_seq, end_seq, turn, start_ts, end_ts,
           trigger_kind, user_preview, reply_preview, file_count, files_json, is_in_flight
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          item.sid,
          row.seq,
          row.startSeq,
          row.endSeq,
          row.turn,
          row.startTs,
          row.endTs,
          row.triggerKind,
          row.userPreview,
          row.replyPreview,
          row.fileCount,
          row.filesJson,
          row.isInFlight,
        ],
      )
    }
    handle.run(
      `INSERT INTO schedule_session_meta (
         session_id, workspace_key, as_of_seq, turn_count, min_ts, max_ts, opening_prompt,
         has_in_flight, schema_version, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         workspace_key = excluded.workspace_key,
         as_of_seq = excluded.as_of_seq,
         turn_count = excluded.turn_count,
         min_ts = excluded.min_ts,
         max_ts = excluded.max_ts,
         opening_prompt = excluded.opening_prompt,
         has_in_flight = excluded.has_in_flight,
         schema_version = excluded.schema_version,
         updated_at = excluded.updated_at`,
      [
        item.sid,
        item.wsKey,
        item.seqVal,
        item.prepared.length,
        item.minTs,
        item.maxTs,
        item.openingPrompt,
        item.anyInFlight ? 1 : 0,
        SCHEDULE_INDEX_SCHEMA_VERSION,
        ts,
      ],
    )
  }

  async function replaceScheduleSessionsBatch(entries = []) {
    const items = (Array.isArray(entries) ? entries : []).map(prepareScheduleSessionWrite).filter(Boolean)
    if (items.length === 0) return

    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      const ts = now()
      handle.run('BEGIN')
      try {
        for (const item of items) {
          writePreparedScheduleItemSync(handle, item, ts)
        }
        handle.run('COMMIT')
      } catch (err) {
        try {
          handle.run('ROLLBACK')
        } catch {
          /* ignore */
        }
        throw err
      }
      await atomicWriteDb(handle, dbPath)
    })
  }

  async function upsertScheduleSessionsTailBatch(entries = []) {
    const prepared = []
    for (const entry of Array.isArray(entries) ? entries : []) {
      const item = prepareScheduleSessionWrite(entry)
      if (!item) continue
      const floorStartSeq = Math.max(0, Math.floor(Number(entry.floorStartSeq) || 0))
      prepared.push({ ...item, floorStartSeq })
    }
    if (prepared.length === 0) return

    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      const ts = now()
      handle.run('BEGIN')
      try {
        for (const item of prepared) {
          handle.run('DELETE FROM schedule_turn_index WHERE session_id = ? AND start_seq >= ?', [
            item.sid,
            item.floorStartSeq,
          ])
          for (const row of item.prepared) {
            handle.run(
              `INSERT OR REPLACE INTO schedule_turn_index (
                 session_id, seq, start_seq, end_seq, turn, start_ts, end_ts,
                 trigger_kind, user_preview, reply_preview, file_count, files_json, is_in_flight
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                item.sid,
                row.seq,
                row.startSeq,
                row.endSeq,
                row.turn,
                row.startTs,
                row.endTs,
                row.triggerKind,
                row.userPreview,
                row.replyPreview,
                row.fileCount,
                row.filesJson,
                row.isInFlight,
              ],
            )
          }
          const agg = queryOne(
            handle,
            `SELECT COUNT(*) AS cnt, MIN(start_ts) AS min_ts, MAX(end_ts) AS max_ts, MAX(is_in_flight) AS any_inf
             FROM schedule_turn_index
             WHERE session_id = ?`,
            [item.sid],
          )
          const existingMeta = queryOne(
            handle,
            'SELECT opening_prompt FROM schedule_session_meta WHERE session_id = ?',
            [item.sid],
          )
          let openingPrompt = String((existingMeta && existingMeta.opening_prompt) || '')
          if (!openingPrompt) {
            const firstHuman = queryOne(
              handle,
              `SELECT user_preview FROM schedule_turn_index
               WHERE session_id = ? AND user_preview <> '' AND trigger_kind = 'human'
               ORDER BY start_seq ASC, seq ASC LIMIT 1`,
              [item.sid],
            )
            const firstAny =
              firstHuman ||
              queryOne(
                handle,
                `SELECT user_preview FROM schedule_turn_index
                 WHERE session_id = ? AND user_preview <> ''
                 ORDER BY start_seq ASC, seq ASC LIMIT 1`,
                [item.sid],
              )
            openingPrompt = String((firstAny && firstAny.user_preview) || item.openingPrompt || '')
          }
          const hasInFlightFlag = item.anyInFlight || Number(agg && agg.any_inf) === 1 ? 1 : 0
          handle.run(
            `INSERT INTO schedule_session_meta (
               session_id, workspace_key, as_of_seq, turn_count, min_ts, max_ts, opening_prompt,
               has_in_flight, schema_version, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(session_id) DO UPDATE SET
               workspace_key = excluded.workspace_key,
               as_of_seq = excluded.as_of_seq,
               turn_count = excluded.turn_count,
               min_ts = excluded.min_ts,
               max_ts = excluded.max_ts,
               opening_prompt = excluded.opening_prompt,
               has_in_flight = excluded.has_in_flight,
               schema_version = excluded.schema_version,
               updated_at = excluded.updated_at`,
            [
              item.sid,
              item.wsKey,
              item.seqVal,
              Math.max(0, Math.floor(Number(agg && agg.cnt) || 0)),
              Math.max(0, Math.floor(Number(agg && agg.min_ts) || 0)),
              Math.max(0, Math.floor(Number(agg && agg.max_ts) || 0)),
              openingPrompt,
              hasInFlightFlag,
              SCHEDULE_INDEX_SCHEMA_VERSION,
              ts,
            ],
          )
        }
        handle.run('COMMIT')
      } catch (err) {
        try {
          handle.run('ROLLBACK')
        } catch {
          /* ignore */
        }
        throw err
      }
      await atomicWriteDb(handle, dbPath)
    })
  }

  async function replaceScheduleSessionTurns(entry = {}) {
    await replaceScheduleSessionsBatch([entry])
  }

  function mapScheduleTurnRow(r) {
    let files = []
    try {
      const parsed = JSON.parse(String(r.files_json || '[]'))
      if (Array.isArray(parsed)) files = parsed.map((f) => String(f || '')).filter(Boolean)
    } catch {
      files = []
    }
    return {
      sessionId: String(r.session_id || ''),
      seq: Math.max(0, Math.floor(Number(r.seq) || 0)),
      startSeq: Math.max(0, Math.floor(Number(r.start_seq) || 0)),
      endSeq: Math.max(0, Math.floor(Number(r.end_seq) || 0)),
      turn: Math.max(1, Math.floor(Number(r.turn) || 1)),
      startTs: Math.max(0, Math.floor(Number(r.start_ts) || 0)),
      endTs: Math.max(0, Math.floor(Number(r.end_ts) || 0)),
      triggerKind: String(r.trigger_kind || 'human') || 'human',
      userPreview: String(r.user_preview || ''),
      replyPreview: String(r.reply_preview || ''),
      fileCount: Math.max(0, Math.floor(Number(r.file_count) || 0)),
      files,
      isInFlight: Number(r.is_in_flight) === 1,
    }
  }

  async function getScheduleTurnsInWindow({ sessionIds, startMs = 0, endMs = Number.MAX_SAFE_INTEGER } = {}) {
    const ids = normalizeUniqueSessionIds(sessionIds)
    if (ids.length === 0) return []
    const lo = Math.max(0, Math.floor(Number(startMs) || 0))
    const hi = Math.max(lo, Math.floor(Number(endMs) || Number.MAX_SAFE_INTEGER))
    const handle = await ensureReady()
    const out = []
    for (let i = 0; i < ids.length; i += SCHEDULE_SQL_CHUNK) {
      const chunk = ids.slice(i, i + SCHEDULE_SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = queryAll(
        handle,
        `SELECT session_id, seq, start_seq, end_seq, turn, start_ts, end_ts,
                trigger_kind, user_preview, reply_preview, file_count, files_json, is_in_flight
         FROM schedule_turn_index
         WHERE session_id IN (${placeholders}) AND end_ts >= ? AND start_ts <= ?
         ORDER BY session_id ASC, start_seq ASC, seq ASC`,
        chunk.concat([lo, hi]),
      )
      for (const r of rows) out.push(mapScheduleTurnRow(r))
    }
    return out
  }

  async function getScheduleSessionTurns(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return []
    const handle = await ensureReady()
    const rows = queryAll(
      handle,
      `SELECT session_id, seq, start_seq, end_seq, turn, start_ts, end_ts,
              trigger_kind, user_preview, reply_preview, file_count, files_json, is_in_flight
       FROM schedule_turn_index
       WHERE session_id = ?
       ORDER BY start_seq ASC, seq ASC`,
      [sid],
    )
    return rows.map(mapScheduleTurnRow)
  }

  async function pruneOrphanedScheduleSessions(liveSessionIds) {
    if (!liveSessionIds || typeof liveSessionIds.has !== 'function' || liveSessionIds.size === 0) return 0
    return runSerializedWrite(async () => {
      const handle = await ensureReady()
      const metaRows = queryAll(handle, 'SELECT session_id FROM schedule_session_meta')
      const deadIds = []
      for (const r of metaRows) {
        const sid = String(r.session_id || '')
        if (sid && !liveSessionIds.has(sid)) deadIds.push(sid)
      }
      if (deadIds.length < 20) return 0
      handle.run('BEGIN')
      try {
        for (let i = 0; i < deadIds.length; i += SCHEDULE_SQL_CHUNK) {
          const chunk = deadIds.slice(i, i + SCHEDULE_SQL_CHUNK)
          const placeholders = chunk.map(() => '?').join(', ')
          handle.run(`DELETE FROM schedule_turn_index WHERE session_id IN (${placeholders})`, chunk)
          handle.run(`DELETE FROM schedule_session_meta WHERE session_id IN (${placeholders})`, chunk)
        }
        handle.run('COMMIT')
      } catch (err) {
        try {
          handle.run('ROLLBACK')
        } catch {
          /* ignore */
        }
        throw err
      }
      await atomicWriteDb(handle, dbPath)
      return deadIds.length
    })
  }

  async function getScheduleCacheStats() {
    const handle = await ensureReady()
    const sRow = queryOne(handle, 'SELECT COUNT(*) AS cnt, MAX(updated_at) AS max_upd FROM schedule_session_meta')
    const tRow = queryOne(handle, 'SELECT COUNT(*) AS cnt FROM schedule_turn_index')
    let dbBytes = 0
    try {
      const st = await fsp.stat(dbPath)
      dbBytes = Number(st.size) || 0
    } catch {
      dbBytes = 0
    }
    return {
      dbPath,
      dbBytes,
      sessionCount: Math.max(0, Math.floor(Number(sRow && sRow.cnt) || 0)),
      turnCount: Math.max(0, Math.floor(Number(tRow && tRow.cnt) || 0)),
      updatedAt: Math.max(0, Math.floor(Number(sRow && sRow.max_upd) || 0)),
    }
  }

  async function resetScheduleIndex() {
    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      handle.run('BEGIN')
      try {
        handle.run('DELETE FROM schedule_turn_index')
        handle.run('DELETE FROM schedule_session_meta')
        handle.run('COMMIT')
      } catch (err) {
        try {
          handle.run('ROLLBACK')
        } catch {
          /* ignore */
        }
        throw err
      }
      await atomicWriteDb(handle, dbPath)
    })
  }

  async function getScheduleSessionsPhases(sessionIds) {
    const ids = normalizeUniqueSessionIds(sessionIds)
    const out = new Map()
    if (ids.length === 0) return out
    const handle = await ensureReady()
    for (let i = 0; i < ids.length; i += SCHEDULE_SQL_CHUNK) {
      const chunk = ids.slice(i, i + SCHEDULE_SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = queryAll(
        handle,
        `SELECT * FROM session_phases
         WHERE session_id IN (${placeholders}) AND schema_version >= ?
         ORDER BY session_id ASC, ordinal ASC, start_seq ASC`,
        chunk.concat([PHASE_SCHEMA_VERSION]),
      )
      for (const r of rows) {
        const sid = String(r.session_id || '')
        if (!sid) continue
        if (!out.has(sid)) out.set(sid, [])
        out.get(sid).push(mapPhaseRow(r, { loaded: true, inherited: false }))
      }
    }
    return out
  }

  async function getScheduleSessionsSummaries(sessionIds) {
    const ids = normalizeUniqueSessionIds(sessionIds)
    const out = new Map()
    if (ids.length === 0) return out
    const handle = await ensureReady()
    for (let i = 0; i < ids.length; i += SCHEDULE_SQL_CHUNK) {
      const chunk = ids.slice(i, i + SCHEDULE_SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = queryAll(
        handle,
        `SELECT session_id, seq, title_22, summary_200
         FROM turn_summaries
         WHERE session_id IN (${placeholders})`,
        chunk,
      )
      for (const r of rows) {
        const sid = String(r.session_id || '')
        const seq = Math.floor(Number(r.seq) || 0)
        if (!sid || seq <= 0) continue
        if (!out.has(sid)) out.set(sid, new Map())
        out.get(sid).set(seq, {
          title22: String(r.title_22 || ''),
          summary200: String(r.summary_200 || ''),
        })
      }
    }
    return out
  }

  async function getScheduleForkMap(sessionIds) {
    const ids = normalizeUniqueSessionIds(sessionIds)
    const out = new Map()
    if (ids.length === 0) return out
    const handle = await ensureReady()
    for (let i = 0; i < ids.length; i += SCHEDULE_SQL_CHUNK) {
      const chunk = ids.slice(i, i + SCHEDULE_SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = queryAll(
        handle,
        `SELECT child_session_id, parent_session_id, fork_at_seq, is_sidechat, created_at
         FROM session_forks
         WHERE child_session_id IN (${placeholders})`,
        chunk,
      )
      for (const r of rows) {
        const cid = String(r.child_session_id || '')
        if (!cid) continue
        out.set(cid, {
          parentSessionId: String(r.parent_session_id || ''),
          forkAtSeq: r.fork_at_seq === null || r.fork_at_seq === undefined ? null : Math.floor(Number(r.fork_at_seq)),
          isSidechat: Number(r.is_sidechat) === 1,
          createdAt: Math.max(0, Math.floor(Number(r.created_at) || 0)),
        })
      }
    }
    return out
  }

  function parseSeqBounds(obj) {
    const startSeq = Math.max(0, Math.floor(Number(obj && (obj.startSeq ?? obj.start_seq)) || 0))
    const endSeq = Math.max(0, Math.floor(Number(obj && (obj.endSeq ?? obj.end_seq)) || 0))
    return { startSeq, endSeq }
  }

  function seqRangesOverlap(aStart, aEnd, bStart, bEnd) {
    return aStart <= bEnd && aEnd >= bStart
  }

  function isLocalManualLockRow(row) {
    if (!row || typeof row !== 'object') return false
    const hasManualFlag = Number(row.title_manual) === 1 || Number(row.boundary_locked) === 1
    if (!hasManualFlag) return false
    const rat = parsePhaseRationale(row.rationale_json)
    return !(rat && rat.syncedFrom)
  }

  function stripSyncedFromRationale(phase) {
    if (!phase || typeof phase !== 'object') return phase
    const rawRat =
      phase.rationale && typeof phase.rationale === 'object'
        ? phase.rationale
        : parsePhaseRationale(phase.rationale_json)
    if (!rawRat || !rawRat.syncedFrom) return phase
    const cleaned = Object.assign({}, rawRat)
    delete cleaned.syncedFrom
    return Object.assign({}, phase, {
      rationale: normalizePhaseRationale(cleaned),
      rationale_json: serializePhaseRationale(cleaned),
    })
  }

  function isSamePhaseRowContent(prevRow, nextPhase) {
    const a = parseSeqBounds(prevRow)
    const b = parseSeqBounds(nextPhase)
    return (
      a.startSeq === b.startSeq &&
      a.endSeq === b.endSeq &&
      Number(prevRow.start_turn) ===
        Math.max(1, Math.floor(Number(nextPhase.startTurn ?? nextPhase.start_turn) || 1)) &&
      Number(prevRow.end_turn) === Math.max(1, Math.floor(Number(nextPhase.endTurn ?? nextPhase.end_turn) || 1)) &&
      String(prevRow.title_18 || '') === String(nextPhase.title18 ?? nextPhase.title_18 ?? '') &&
      normalizePhaseType(prevRow.phase_type) === normalizePhaseType(nextPhase.phaseType ?? nextPhase.phase_type) &&
      normalizePhaseStatus(prevRow.status) === normalizePhaseStatus(nextPhase.status) &&
      String(prevRow.one_line_36 || '') === String(nextPhase.oneLine36 ?? nextPhase.one_line_36 ?? '') &&
      String(prevRow.recap_200 || '') === String(nextPhase.recap200 ?? nextPhase.recap_200 ?? '') &&
      (Number(prevRow.title_manual) === 1) === Boolean(nextPhase.titleManual || Number(nextPhase.title_manual) === 1) &&
      (Number(prevRow.boundary_locked) === 1) ===
        Boolean(nextPhase.boundaryLocked || Number(nextPhase.boundary_locked) === 1)
    )
  }

  function attachSyncedFrom(phase, sourceSid) {
    const rawRat =
      phase && phase.rationale && typeof phase.rationale === 'object'
        ? phase.rationale
        : parsePhaseRationale(phase && phase.rationale_json)
    const nextRat = Object.assign(
      {
        source:
          (rawRat && rawRat.source) ||
          (phase &&
          (phase.titleManual ||
            phase.boundaryLocked ||
            Number(phase.title_manual) === 1 ||
            Number(phase.boundary_locked) === 1)
            ? 'manual'
            : 'agent'),
        cutSummary: (rawRat && rawRat.cutSummary) || '',
        confidence: (rawRat && rawRat.confidence) || 'high',
        clues: Array.isArray(rawRat && rawRat.clues) ? rawRat.clues : [],
        inspectedTurns: Array.isArray(rawRat && rawRat.inspectedTurns) ? rawRat.inspectedTurns : [],
      },
      { syncedFrom: String(sourceSid || '').trim() },
    )
    return Object.assign({}, phase, {
      rationale: nextRat,
      rationale_json: serializePhaseRationale(nextRat),
    })
  }

  function readScheduleTurnsForSessionsSync(handle, sessionIds) {
    const ids = normalizeUniqueSessionIds(sessionIds)
    const out = new Map()
    if (ids.length === 0) return out
    for (let i = 0; i < ids.length; i += SCHEDULE_SQL_CHUNK) {
      const chunk = ids.slice(i, i + SCHEDULE_SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = queryAll(
        handle,
        `SELECT session_id, seq, start_seq, end_seq, turn, start_ts, end_ts, user_preview
         FROM schedule_turn_index
         WHERE session_id IN (${placeholders})
         ORDER BY session_id ASC, start_seq ASC, seq ASC`,
        chunk,
      )
      for (const r of rows) {
        const sid = String(r.session_id || '')
        if (!sid) continue
        const item = {
          seq: Math.max(0, Math.floor(Number(r.seq) || 0)),
          startSeq: Math.max(0, Math.floor(Number(r.start_seq) || 0)),
          endSeq: Math.max(0, Math.floor(Number(r.end_seq) || 0)),
          turn: Math.max(1, Math.floor(Number(r.turn) || 1)),
          startTs: Math.max(0, Math.floor(Number(r.start_ts) || 0)),
          endTs: Math.max(0, Math.floor(Number(r.end_ts) || 0)),
          userPreview: String(r.user_preview || ''),
        }
        item.fp = turnDedupFingerprint(item)
        if (!out.has(sid)) out.set(sid, [])
        out.get(sid).push(item)
      }
    }
    return out
  }

  function findExplicitForkCutMapSync(handle, sourceSid) {
    const out = new Map()
    const start = String(sourceSid || '').trim()
    if (!start) return out
    const rows = queryAll(handle, 'SELECT child_session_id, parent_session_id, fork_at_seq FROM session_forks')
    if (rows.length === 0) return out
    const adj = new Map()
    const addEdge = (a, b, cut) => {
      if (!a || !b || a === b) return
      if (!adj.has(a)) adj.set(a, [])
      adj.get(a).push({ to: b, cut })
    }
    for (const r of rows) {
      const c = String(r.child_session_id || '').trim()
      const p = String(r.parent_session_id || '').trim()
      const cut =
        r.fork_at_seq === null || r.fork_at_seq === undefined ? 0 : Math.max(0, Math.floor(Number(r.fork_at_seq) || 0))
      if (c && p) {
        addEdge(c, p, cut)
        addEdge(p, c, cut)
      }
    }
    const queue = [{ sid: start, cut: Infinity, depth: 0 }]
    const bestCut = new Map([[start, Infinity]])
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur.depth >= 8) continue
      const edges = adj.get(cur.sid) || []
      for (const e of edges) {
        const nextCut = e.cut > 0 ? Math.min(cur.cut, e.cut) : 0
        if (nextCut <= 0) continue
        const prev = bestCut.get(e.to) || 0
        if (nextCut > prev) {
          bestCut.set(e.to, nextCut)
          if (e.to !== start) out.set(e.to, nextCut)
          queue.push({ sid: e.to, cut: nextCut, depth: cur.depth + 1 })
        }
      }
    }
    return out
  }

  function chapterMatchesPeerTurns(phase, srcTurns, peerTurns, fallbackCutSeq = 0) {
    const pStart = Math.max(0, Math.floor(Number(phase && (phase.startSeq ?? phase.start_seq)) || 0))
    const pEnd = Math.max(0, Math.floor(Number(phase && (phase.endSeq ?? phase.end_seq)) || 0))
    if (pEnd <= 0 || pEnd < pStart) return false

    if (Array.isArray(srcTurns) && srcTurns.length > 0 && Array.isArray(peerTurns) && peerTurns.length > 0) {
      const spanSrc = srcTurns.filter((t) => t.endSeq >= pStart && t.startSeq <= pEnd)
      const spanPeer = peerTurns.filter((t) => t.endSeq >= pStart && t.startSeq <= pEnd)
      if (spanSrc.length === 0 || spanSrc.length !== spanPeer.length) return false
      for (let i = 0; i < spanSrc.length; i += 1) {
        const a = spanSrc[i]
        const b = spanPeer[i]
        if (a.startSeq !== b.startSeq || a.endSeq !== b.endSeq) return false
        if (!a.fp || a.fp !== b.fp) return false
      }
      return true
    }

    return fallbackCutSeq > 0 && pEnd <= fallbackCutSeq
  }

  function findCandidatePeerIdsByTimestampsSync(handle, startTimestamps, excludeSet) {
    const tsList = Array.from(startTimestamps).filter((n) => Number.isFinite(n) && n > 0)
    const found = new Set()
    for (let i = 0; i < tsList.length; i += SCHEDULE_SQL_CHUNK) {
      const chunk = tsList.slice(i, i + SCHEDULE_SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = queryAll(
        handle,
        `SELECT DISTINCT session_id FROM schedule_turn_index WHERE start_ts IN (${placeholders})`,
        chunk,
      )
      for (const r of rows) {
        const sid = String(r.session_id || '').trim()
        if (sid && (!excludeSet || !excludeSet.has(sid))) found.add(sid)
      }
    }
    return found
  }

  async function hasScheduleSessionIndex(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return false
    const handle = await ensureReady()
    const row = queryOne(handle, 'SELECT turn_count FROM schedule_session_meta WHERE session_id = ?', [sid])
    return Boolean(row && Number(row.turn_count) > 0)
  }

  async function ensureScheduleSessionTurnsIndexed({
    sessionId,
    workspaceKey = '',
    asOfSeq = 0,
    hasInFlight = false,
    turns = [],
  } = {}) {
    const item = prepareScheduleSessionWrite({ sessionId, workspaceKey, asOfSeq, hasInFlight, turns })
    if (!item || item.prepared.length === 0) return { updated: false }
    let updated = false
    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      const existing = queryOne(
        handle,
        'SELECT as_of_seq, turn_count, schema_version FROM schedule_session_meta WHERE session_id = ?',
        [item.sid],
      )
      if (
        existing &&
        Number(existing.schema_version) === SCHEDULE_INDEX_SCHEMA_VERSION &&
        Number(existing.as_of_seq) >= item.seqVal &&
        Number(existing.turn_count) >= item.prepared.length
      ) {
        return
      }
      const ts = now()
      handle.run('BEGIN')
      try {
        writePreparedScheduleItemSync(handle, item, ts)
        handle.run('COMMIT')
        updated = true
      } catch (err) {
        try {
          handle.run('ROLLBACK')
        } catch {
          /* ignore */
        }
        throw err
      }
      await atomicWriteDb(handle, dbPath)
    })
    return { updated }
  }

  /**
   * Core synchronous fork-sync routine executed inside an active write transaction.
   * Respects target branch local manual locks (`title_manual`/`boundary_locked` without `syncedFrom`),
   * optionally respects target rejections, and never deletes unlocked peer chapters covered by a
   * source span whose replacement was blocked by a local lock or rejection.
   */
  function applyForkSyncInTxSync(
    handle,
    { sourceSid, phases = [], removedPhases = [], sharedRange = null, respectRejections = true, ts },
  ) {
    const syncedSessionIds = []
    const phaseList = Array.isArray(phases) ? phases.filter((p) => p && typeof p === 'object') : []
    const removeList = Array.isArray(removedPhases) ? removedPhases.filter((p) => p && typeof p === 'object') : []
    if (!sourceSid || (phaseList.length === 0 && removeList.length === 0)) {
      return syncedSessionIds
    }

    const srcTurnsMap = readScheduleTurnsForSessionsSync(handle, [sourceSid])
    const srcTurns = srcTurnsMap.get(sourceSid) || []
    const tsSet = new Set(srcTurns.map((t) => t.startTs).filter((n) => n > 0))
    const exclude = new Set([sourceSid])
    const candidatePeers = findCandidatePeerIdsByTimestampsSync(handle, tsSet, exclude)
    const explicitCuts = findExplicitForkCutMapSync(handle, sourceSid)
    for (const peerSid of explicitCuts.keys()) {
      if (peerSid && peerSid !== sourceSid) candidatePeers.add(peerSid)
    }
    if (candidatePeers.size === 0) return syncedSessionIds

    const peerList = Array.from(candidatePeers)
    const peerTurnsMap = readScheduleTurnsForSessionsSync(handle, peerList)

    for (const peerSid of peerList) {
      const peerTurns = peerTurnsMap.get(peerSid) || []
      const fallbackCut = explicitCuts.get(peerSid) || 0
      const peerRaw = readSessionPhasesRawSync(handle, peerSid)
      const peerExisting = peerRaw.filter((r) => Math.max(1, Number(r.schema_version) || 1) >= PHASE_SCHEMA_VERSION)
      const peerLocalLocks = peerExisting.filter(isLocalManualLockRow)
      const peerRejections = new Set(readRejectedCutsSync(handle, peerSid))

      const overlapsLocalLock = (s, e) =>
        peerLocalLocks.some((r) => {
          const rb = parseSeqBounds(r)
          return seqRangesOverlap(rb.startSeq, rb.endSeq, s, e)
        })

      const toInsert = []
      const blockedSourceSpans = []
      for (const ph of phaseList) {
        const pb = parseSeqBounds(ph)
        if (pb.endSeq <= 0 || pb.endSeq < pb.startSeq) continue
        if (!chapterMatchesPeerTurns(ph, srcTurns, peerTurns, fallbackCut)) continue
        if (overlapsLocalLock(pb.startSeq, pb.endSeq) || (respectRejections && peerRejections.has(pb.endSeq))) {
          blockedSourceSpans.push(pb)
          continue
        }
        toInsert.push(ph)
      }

      const toRemove = removeList.filter((rem) => {
        const rb = parseSeqBounds(rem)
        if (rb.endSeq <= 0 || rb.endSeq < rb.startSeq) return false
        if (!chapterMatchesPeerTurns(rem, srcTurns, peerTurns, fallbackCut)) return false
        if (overlapsLocalLock(rb.startSeq, rb.endSeq)) return false
        return true
      })

      if (toInsert.length === 0 && toRemove.length === 0) continue

      const deleteIds = new Set()
      for (const existingRow of peerExisting) {
        if (isLocalManualLockRow(existingRow)) continue
        const eb = parseSeqBounds(existingRow)
        const pid = String(existingRow.phase_id || '')
        if (!pid) continue

        const hitInsert = toInsert.some((ph) => {
          const pb = parseSeqBounds(ph)
          return seqRangesOverlap(pb.startSeq, pb.endSeq, eb.startSeq, eb.endSeq)
        })
        const hitRemove = toRemove.some((rem) => {
          const rb = parseSeqBounds(rem)
          return seqRangesOverlap(rb.startSeq, rb.endSeq, eb.startSeq, eb.endSeq)
        })
        const blockedBySkippedSource = blockedSourceSpans.some((sb) =>
          seqRangesOverlap(sb.startSeq, sb.endSeq, eb.startSeq, eb.endSeq),
        )
        const hitSharedRange =
          Boolean(sharedRange) &&
          !blockedBySkippedSource &&
          seqRangesOverlap(sharedRange.lo, sharedRange.hi, eb.startSeq, eb.endSeq) &&
          chapterMatchesPeerTurns(existingRow, srcTurns, peerTurns, fallbackCut)

        if (hitInsert || hitRemove || hitSharedRange) {
          deleteIds.add(pid)
        }
      }

      if (deleteIds.size === 0 && toInsert.length === 0) continue

      handle.run('DELETE FROM session_phases WHERE session_id = ? AND schema_version < ?', [
        peerSid,
        PHASE_SCHEMA_VERSION,
      ])
      for (const pid of deleteIds) {
        handle.run('DELETE FROM session_phases WHERE session_id = ? AND phase_id = ?', [peerSid, pid])
      }
      if (toInsert.length > 0) {
        const preparedRows = toInsert.map((ph) => attachSyncedFrom(ph, sourceSid))
        insertPhaseRowsSync(handle, peerSid, preparedRows, ts)
      }
      reindexSessionPhasesSync(handle, peerSid)
      syncedSessionIds.push(peerSid)
    }

    return syncedSessionIds
  }

  async function runStandaloneForkSync(sourceSid, syncArgs) {
    const sid = String(sourceSid || '').trim()
    if (!sid) return { syncedSessions: 0, syncedSessionIds: [] }
    let syncedSessionIds = []
    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      const ts = now()
      handle.run('BEGIN')
      try {
        syncedSessionIds = applyForkSyncInTxSync(handle, Object.assign({ sourceSid: sid, ts }, syncArgs))
        handle.run('COMMIT')
      } catch (err) {
        try {
          handle.run('ROLLBACK')
        } catch {
          /* ignore */
        }
        throw err
      }
      if (syncedSessionIds.length > 0) {
        await atomicWriteDb(handle, dbPath)
      }
    })
    return { syncedSessions: syncedSessionIds.length, syncedSessionIds }
  }

  async function syncRangePhasesToForks({ sessionId, fromSeq = 0, toSeq = Number.MAX_SAFE_INTEGER, phases = [] } = {}) {
    const lo = Math.max(0, Math.floor(Number(fromSeq) || 0))
    const hi = Math.max(lo, Math.floor(Number(toSeq) || Number.MAX_SAFE_INTEGER))
    return runStandaloneForkSync(sessionId, {
      phases,
      removedPhases: [],
      sharedRange: { lo, hi },
      respectRejections: true,
    })
  }

  async function syncSpanPhasesToForks({ sessionId, spans = [] } = {}) {
    return runStandaloneForkSync(sessionId, {
      phases: spans,
      removedPhases: [],
      sharedRange: null,
      respectRejections: true,
    })
  }

  async function syncManualPhasesToForks({ sessionId, phases = [], removedPhases = [] } = {}) {
    return runStandaloneForkSync(sessionId, {
      phases,
      removedPhases,
      sharedRange: null,
      respectRejections: false,
    })
  }

  /**
   * Atomically save manual chapter edits on `sessionId`, clear `syncedFrom` only on locally
   * added/edited rows (preserving untouched synced copies), and propagate additions/edits/deletions
   * to all matching fork peers inside ONE serialized SQLite transaction.
   */
  async function saveManualPhasesAndSync({ sessionId, phases = [], preserveUnloadedBeforeSeq = 0 } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) return { phases: [], syncedForkCount: 0, syncedSessionIds: [] }
    const cutoff = Math.max(0, Math.floor(Number(preserveUnloadedBeforeSeq) || 0))
    const rawList = (Array.isArray(phases) ? phases : []).filter((p) => !p || !p.inherited)
    let syncedSessionIds = []

    await runSerializedWrite(async () => {
      const handle = await ensureReady()
      const ts = now()
      handle.run('BEGIN')
      try {
        const prevOwnRows = readSessionPhasesRawSync(handle, sid).filter(
          (r) => Math.max(1, Number(r.schema_version) || 1) >= PHASE_SCHEMA_VERSION,
        )

        const changedOrAdded = []
        const preparedList = rawList.map((raw) => {
          if (!raw || typeof raw !== 'object') return raw
          const prevMatch = prevOwnRows.find((old) => isSamePhaseRowContent(old, raw))
          if (prevMatch) {
            return raw
          }
          const localPhase = stripSyncedFromRationale(raw)
          const lb = parseSeqBounds(localPhase)
          if (cutoff === 0 || lb.endSeq >= cutoff) {
            changedOrAdded.push(localPhase)
          }
          return localPhase
        })

        const filtered = cutoff > 0 ? preparedList.filter((p) => parseSeqBounds(p).endSeq >= cutoff) : preparedList

        const removedPhases = prevOwnRows
          .filter((old) => {
            const ob = parseSeqBounds(old)
            if (cutoff > 0 && ob.endSeq < cutoff) return false
            return !filtered.some((cur) => {
              const cb = parseSeqBounds(cur)
              return seqRangesOverlap(cb.startSeq, cb.endSeq, ob.startSeq, ob.endSeq)
            })
          })
          .map((old) => mapPhaseRow(old, { loaded: true, inherited: false }))

        handle.run('DELETE FROM session_phases WHERE session_id = ? AND schema_version < ?', [
          sid,
          PHASE_SCHEMA_VERSION,
        ])
        if (cutoff > 0) {
          handle.run('DELETE FROM session_phases WHERE session_id = ? AND end_seq >= ?', [sid, cutoff])
        } else {
          handle.run('DELETE FROM session_phases WHERE session_id = ?', [sid])
        }
        insertPhaseRowsSync(handle, sid, filtered, ts)
        reindexSessionPhasesSync(handle, sid)

        if (changedOrAdded.length > 0 || removedPhases.length > 0) {
          syncedSessionIds = applyForkSyncInTxSync(handle, {
            sourceSid: sid,
            phases: changedOrAdded,
            removedPhases,
            sharedRange: null,
            respectRejections: false,
            ts,
          })
        }
        handle.run('COMMIT')
      } catch (err) {
        try {
          handle.run('ROLLBACK')
        } catch {
          /* ignore */
        }
        throw err
      }
      await atomicWriteDb(handle, dbPath)
    })

    const saved = await getSessionPhases({ sessionId: sid })
    return Object.assign({}, saved, {
      syncedForkCount: syncedSessionIds.length,
      syncedSessionIds,
    })
  }

  async function backfillForkFamilyPhases({ sessionIds = [] } = {}) {
    const targets = normalizeUniqueSessionIds(sessionIds)
    if (targets.length === 0) return { updatedSessions: 0, addedPhases: 0 }
    const handle = await ensureReady()

    // Fast pre-check: if no session in DB has v2 phases, exit in <0.1ms with zero write lock.
    const donorSidRows = queryAll(
      handle,
      'SELECT DISTINCT session_id FROM session_phases WHERE schema_version >= ? AND (frozen = 1 OR boundary_locked = 1)',
      [PHASE_SCHEMA_VERSION],
    )
    const allDonorSids = donorSidRows.map((r) => String(r.session_id || '').trim()).filter(Boolean)
    if (allDonorSids.length === 0) return { updatedSessions: 0, addedPhases: 0 }

    const targetTurnsMap = readScheduleTurnsForSessionsSync(handle, targets)
    const indexedTargets = targets.filter((sid) => {
      const arr = targetTurnsMap.get(sid)
      return Array.isArray(arr) && arr.length > 0
    })
    if (indexedTargets.length === 0) return { updatedSessions: 0, addedPhases: 0 }

    const targetStartTs = new Set()
    for (const sid of indexedTargets) {
      for (const t of targetTurnsMap.get(sid)) {
        if (t.startTs > 0) targetStartTs.add(t.startTs)
      }
    }
    if (targetStartTs.size === 0) return { updatedSessions: 0, addedPhases: 0 }

    const candidatePeerSet = findCandidatePeerIdsByTimestampsSync(handle, targetStartTs, null)
    const activeDonors = allDonorSids.filter((sid) => candidatePeerSet.has(sid))
    if (activeDonors.length === 0) return { updatedSessions: 0, addedPhases: 0 }

    const donorTurnsMap = readScheduleTurnsForSessionsSync(handle, activeDonors)
    const donorMetaMap = await getScheduleSessionMetas(activeDonors)
    const donorPhasesMap = new Map()
    for (const dsid of activeDonors) {
      const rows = readSessionPhasesRawSync(handle, dsid).filter(
        (r) =>
          Math.max(1, Number(r.schema_version) || 1) >= PHASE_SCHEMA_VERSION &&
          (Number(r.frozen) === 1 || Number(r.boundary_locked) === 1),
      )
      if (rows.length > 0) donorPhasesMap.set(dsid, rows)
    }
    if (donorPhasesMap.size === 0) return { updatedSessions: 0, addedPhases: 0 }

    const planByTarget = new Map()

    for (const targetSid of indexedTargets) {
      const tTurns = targetTurnsMap.get(targetSid) || []
      const tTsSet = new Set(tTurns.map((t) => t.startTs))
      const existingRows = readSessionPhasesRawSync(handle, targetSid).filter(
        (r) => Math.max(1, Number(r.schema_version) || 1) >= PHASE_SCHEMA_VERSION,
      )
      const rejections = new Set(readRejectedCutsSync(handle, targetSid))
      const occupied = existingRows
        .map((r) => [Number(r.start_seq) || 0, Number(r.end_seq) || 0])
        .filter(([s, e]) => s > 0 && e > 0)

      const candidates = []
      for (const [donorSid, dPhases] of donorPhasesMap.entries()) {
        if (donorSid === targetSid) continue
        const dTurns = donorTurnsMap.get(donorSid) || []
        if (dTurns.length === 0) continue
        let sharesAnyTs = false
        for (const dt of dTurns) {
          if (tTsSet.has(dt.startTs)) {
            sharesAnyTs = true
            break
          }
        }
        if (!sharesAnyTs) continue
        const donorDepth = (donorMetaMap.get(donorSid) && donorMetaMap.get(donorSid).turnCount) || dTurns.length
        for (const r of dPhases) {
          const pStart = Number(r.start_seq) || 0
          const pEnd = Number(r.end_seq) || 0
          if (pStart <= 0 || pEnd < pStart) continue
          if (rejections.has(pEnd)) continue
          if (occupied.some(([s, e]) => pStart <= e && pEnd >= s)) continue
          if (!chapterMatchesPeerTurns(r, dTurns, tTurns, 0)) continue
          const isLocalManual = isLocalManualLockRow(r)
          const isAnyManual = Number(r.title_manual) === 1 || Number(r.boundary_locked) === 1
          candidates.push({
            donorSid,
            row: r,
            isLocalManual,
            isAnyManual,
            updatedAt: Number(r.updated_at) || 0,
            donorDepth,
          })
        }
      }

      if (candidates.length === 0) continue
      candidates.sort(
        (a, b) =>
          (b.isLocalManual ? 1 : 0) - (a.isLocalManual ? 1 : 0) ||
          (b.isAnyManual ? 1 : 0) - (a.isAnyManual ? 1 : 0) ||
          b.updatedAt - a.updatedAt ||
          b.donorDepth - a.donorDepth ||
          String(a.row.phase_id || '').localeCompare(String(b.row.phase_id || '')),
      )

      const accepted = []
      const acceptedRanges = occupied.slice()
      for (const cand of candidates) {
        const s = Number(cand.row.start_seq) || 0
        const e = Number(cand.row.end_seq) || 0
        if (acceptedRanges.some(([os, oe]) => s <= oe && e >= os)) continue
        acceptedRanges.push([s, e])
        accepted.push(attachSyncedFrom(mapPhaseRow(cand.row, { loaded: true, inherited: false }), cand.donorSid))
      }

      if (accepted.length > 0) {
        planByTarget.set(targetSid, accepted)
      }
    }

    if (planByTarget.size === 0) return { updatedSessions: 0, addedPhases: 0 }

    let updatedSessions = 0
    let addedPhases = 0
    await runSerializedWrite(async () => {
      const wHandle = await ensureReady()
      const ts = now()
      wHandle.run('BEGIN')
      try {
        for (const [targetSid, planned] of planByTarget.entries()) {
          const currentRows = readSessionPhasesRawSync(wHandle, targetSid).filter(
            (r) => Math.max(1, Number(r.schema_version) || 1) >= PHASE_SCHEMA_VERSION,
          )
          const currentRanges = currentRows
            .map((r) => [Number(r.start_seq) || 0, Number(r.end_seq) || 0])
            .filter(([s, e]) => s > 0 && e > 0)
          const currentRejections = new Set(readRejectedCutsSync(wHandle, targetSid))
          const stillValid = planned.filter(
            (p) =>
              !currentRejections.has(p.endSeq) && !currentRanges.some(([s, e]) => p.startSeq <= e && p.endSeq >= s),
          )
          if (stillValid.length === 0) continue
          insertPhaseRowsSync(wHandle, targetSid, stillValid, ts)
          reindexSessionPhasesSync(wHandle, targetSid)
          updatedSessions += 1
          addedPhases += stillValid.length
        }
        wHandle.run('COMMIT')
      } catch (err) {
        try {
          wHandle.run('ROLLBACK')
        } catch {
          /* ignore */
        }
        throw err
      }
      if (addedPhases > 0) {
        await atomicWriteDb(wHandle, dbPath)
      }
    })

    return { updatedSessions, addedPhases }
  }

  async function countSharedForkSessionsForRange({ sessionId, startSeq = 0, endSeq = 0 } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) return 0
    const handle = await ensureReady()
    const lo = Math.max(0, Math.floor(Number(startSeq) || 0))
    const hi = Math.max(0, Math.floor(Number(endSeq) || 0))
    const turnsMap = readScheduleTurnsForSessionsSync(handle, [sid])
    const allSrc = turnsMap.get(sid) || []
    const slice = lo > 0 && hi >= lo ? allSrc.filter((t) => t.endSeq >= lo && t.startSeq <= hi) : allSrc
    if (slice.length === 0) return 0
    const fpSet = new Set(slice.map((t) => t.fp).filter(Boolean))
    const tsSet = new Set(slice.map((t) => t.startTs).filter((n) => n > 0))
    if (fpSet.size === 0 || tsSet.size === 0) return 0

    const exclude = new Set([sid])
    const candidates = findCandidatePeerIdsByTimestampsSync(handle, tsSet, exclude)
    if (candidates.size === 0) return 0
    const peerTurnsMap = readScheduleTurnsForSessionsSync(handle, Array.from(candidates))
    let shared = 0
    for (const peerTurns of peerTurnsMap.values()) {
      if (peerTurns.some((t) => t.fp && fpSet.has(t.fp))) {
        shared += 1
      }
    }
    return shared
  }

  return {
    getDbPath,
    getWriteVersion,
    getLineage,
    getForkInfo,
    recordFork,
    upsertSummary,
    getSummaries,
    getSessionPhases,
    replacePhasesInRange,
    replacePhaseSpans,
    saveManualPhases,
    saveManualPhasesAndSync,
    listRejectedCuts,
    recordRejectedCut,
    hasScheduleSessionIndex,
    ensureScheduleSessionTurnsIndexed,
    syncRangePhasesToForks,
    syncSpanPhasesToForks,
    syncManualPhasesToForks,
    backfillForkFamilyPhases,
    countSharedForkSessionsForRange,
    getScheduleSessionMetas,
    getScheduleSessionLastTurns,
    replaceScheduleSessionTurns,
    replaceScheduleSessionsBatch,
    upsertScheduleSessionsTailBatch,
    getScheduleTurnsInWindow,
    getScheduleSessionTurns,
    pruneOrphanedScheduleSessions,
    getScheduleCacheStats,
    resetScheduleIndex,
    getScheduleSessionsPhases,
    getScheduleSessionsSummaries,
    getScheduleForkMap,
    listSearchHistory,
    recordSearchHistory,
    clearSearchHistory,
    getCachedSearch,
    upsertCachedSearch,
    appendUsageLog,
    listUsageLogs,
    clearUsageLogs,
    purgeSessionsData,
    migrateSessionsData,
    reset,
    close,
  }
}

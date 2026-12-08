/**
 * Host-side WASM SQLite (`sql.js`) dual-store for M9.8 Prism:
 *
 * 1. `<dataDir>/prism/prism.db` (persistent user config, presets, real token ledger)
 * 2. `<cacheDir>/prism-cache.db` (disposable briefing JSON cache)
 *
 * Zero native C++ `.node` dependencies, lazy initialization on first access,
 * atomic temp-file + rename persistence, Fail-Closed corrupt DB rebuild, and
 * strict NULL preservation for missing provider token counts.
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { prismCacheDir } from './cache.js'
import { loadSqlJs, resolveSqlWasmDir } from './vendor-resolve.js'

export const GAZETTE_MAX_RETAINED_ISSUES = 10
const VALID_GAZETTE_STANCES = new Set(['independent', 'communicative', 'commentary'])
const VALID_GAZETTE_TONES = new Set([
  'professional',
  'accessible',
  'relaxed',
  'auto',
  'feature',
  'economist',
  'sciam',
  '3b1b',
  'engblog',
  'nature',
  'poster',
])

export const BUILTIN_PRISM_PRESETS = Object.freeze([
  Object.freeze({
    id: 'project',
    name: '项目推进',
    isBuiltin: true,
    columns: Object.freeze([
      Object.freeze({
        title: '✅ 已达成 / 现有成果',
        focusNote: '已落地模块与交付产出',
      }),
      Object.freeze({
        title: '🔥 近期推进 / 核心变动',
        focusNote: '近期改动与提交重心',
      }),
      Object.freeze({
        title: '🧭 待办路线 / 下一步',
        focusNote: '路线图与待办推进',
      }),
    ]),
  }),
  Object.freeze({
    id: 'collection',
    name: '资料文献库',
    isBuiltin: true,
    columns: Object.freeze([
      Object.freeze({
        title: '📚 核心主题脉络',
        focusNote: '核心主题与知识结论',
      }),
      Object.freeze({
        title: '✨ 近期新增资料',
        focusNote: '近期新增与修订要点',
      }),
      Object.freeze({
        title: '🎯 推荐导读入口',
        focusNote: '优先阅读入口与顺序',
      }),
    ]),
  }),
  Object.freeze({
    id: 'general',
    name: '通用归档',
    isBuiltin: true,
    columns: Object.freeze([
      Object.freeze({
        title: '🗂️ 目录构成现状',
        focusNote: '子目录与类型分布',
      }),
      Object.freeze({
        title: '⏱️ 近期高频产出',
        focusNote: '近期集中新增与更新',
      }),
      Object.freeze({
        title: '📌 关键文件线索',
        focusNote: '关键说明与核心产物',
      }),
    ]),
  }),
])

/** Normalize a directory path to canonical lowercase forward-slash key. */
export function normalizePrismPathKey(value) {
  const raw = String(value == null ? '' : value)
    .trim()
    .replace(/^\\\\\?\\/, '')
  if (!raw) return ''
  let resolved
  try {
    resolved = path.resolve(raw)
  } catch {
    resolved = raw
  }
  let normalized = resolved.replace(/\\/g, '/').replace(/\/+/g, '/')
  while (normalized.length > 1 && normalized.endsWith('/')) {
    if (/^[a-zA-Z]:\/$/.test(normalized)) break
    normalized = normalized.slice(0, -1)
  }
  return normalized.toLowerCase()
}

function nullableInt(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  if (!Number.isFinite(num)) return null
  return Math.round(num)
}

function clampInt(value, fallback, min, max) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

function safeJsonParse(text, fallback) {
  if (typeof text !== 'string' || !text.trim()) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

function sanitizeColumns(columns) {
  if (!Array.isArray(columns)) return []
  const out = []
  for (const col of columns.slice(0, 4)) {
    if (!col || typeof col !== 'object') continue
    const title = String(col.title || '')
      .trim()
      .slice(0, 48)
    if (!title) continue
    const focusNote = String(col.focusNote || '')
      .trim()
      .slice(0, 60)
    out.push({ title, focusNote })
  }
  return out
}

function sanitizeStringArray(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const clean = String(item == null ? '' : item)
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out
}

function sanitizeTextList(list, maxItems = 48, maxChars = 120) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (out.length >= maxItems) break
    const clean = String(item == null ? '' : item)
      .trim()
      .slice(0, maxChars)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out
}

function sanitizeLensModels(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const lensId = String(rawKey || '')
      .trim()
      .toLowerCase()
    if (!/^[a-z0-9_-]{1,32}$/.test(lensId)) continue
    const spec = String(rawVal == null ? '' : rawVal).trim()
    if (spec) out[lensId] = spec
  }
  return out
}

function sanitizeLensId(raw, fallback = 'briefing') {
  const clean = String(raw == null ? '' : raw)
    .trim()
    .toLowerCase()
  return /^[a-z0-9_-]{1,32}$/.test(clean) ? clean : fallback
}

function sanitizeGazetteStance(raw, fallback = 'independent') {
  const clean = String(raw == null ? '' : raw)
    .trim()
    .toLowerCase()
  return VALID_GAZETTE_STANCES.has(clean) ? clean : fallback
}

function sanitizeGazetteTone(raw, fallback = 'accessible') {
  const clean = String(raw == null ? '' : raw)
    .trim()
    .toLowerCase()
  return VALID_GAZETTE_TONES.has(clean) ? clean : fallback
}

function sanitizeGazetteEditorialDepth(raw, fallback = 'deep') {
  const clean = String(raw == null ? '' : raw)
    .trim()
    .toLowerCase()
  if (clean === 'deep' || clean === 'fast') return clean
  return fallback
}

function sanitizeWishlist(list, nowFn) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (out.length >= 32) break
    if (!item || typeof item !== 'object') continue
    const topic = String(item.topic || '')
      .trim()
      .slice(0, 140)
    if (!topic) continue
    const id = String(item.id || '').trim() || `wish-${crypto.randomUUID().slice(0, 8)}`
    if (seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      topic,
      persistent: Boolean(item.persistent),
      targetPaths: sanitizeStringArray(item.targetPaths).slice(0, 8),
      createdAt: Number.isFinite(Number(item.createdAt)) ? Math.round(Number(item.createdAt)) : nowFn(),
    })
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

function initMainSchema(db, now) {
  db.run(`
    CREATE TABLE IF NOT EXISTS folder_configs (
      path_key TEXT PRIMARY KEY,
      raw_path TEXT NOT NULL,
      excluded_paths_json TEXT NOT NULL DEFAULT '[]',
      anchor_paths_json TEXT NOT NULL DEFAULT '[]',
      include_git INTEGER NOT NULL DEFAULT 1,
      recent_sample_count INTEGER NOT NULL DEFAULT 5,
      auto_refresh INTEGER NOT NULL DEFAULT 0,
      cooldown_sec INTEGER NOT NULL DEFAULT 180,
      preset_id TEXT NOT NULL DEFAULT 'auto',
      model_spec TEXT NOT NULL DEFAULT '',
      custom_columns_json TEXT NOT NULL DEFAULT '[]',
      refresh_on_open INTEGER DEFAULT NULL,
      auto_enter_prism INTEGER DEFAULT NULL,
      lens_models_json TEXT NOT NULL DEFAULT '{}',
      active_lens_id TEXT NOT NULL DEFAULT 'briefing',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prism_global_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prism_history (
      path_key TEXT PRIMARY KEY,
      raw_path TEXT NOT NULL,
      last_opened_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prism_history_opened
      ON prism_history(last_opened_at DESC);
    CREATE TABLE IF NOT EXISTS semantic_presets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      columns_json TEXT NOT NULL,
      is_builtin INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS token_usage_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL,
      path_key TEXT NOT NULL,
      raw_path TEXT NOT NULL,
      lens_id TEXT NOT NULL DEFAULT 'briefing',
      channel TEXT NOT NULL,
      provider TEXT,
      model TEXT,
      uncached_input_tokens INTEGER,
      cache_read_tokens INTEGER,
      output_tokens INTEGER,
      total_tokens INTEGER,
      duration_ms INTEGER,
      status TEXT NOT NULL,
      error_code TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_token_usage_path_time
      ON token_usage_logs(path_key, created_at DESC);
    CREATE TABLE IF NOT EXISTS gazette_editorial_configs (
      path_key TEXT PRIMARY KEY,
      raw_path TEXT NOT NULL,
      masthead_title TEXT NOT NULL DEFAULT '',
      narrative_stance TEXT NOT NULL DEFAULT 'independent',
      tone_style TEXT NOT NULL DEFAULT 'accessible',
      auto_publish INTEGER NOT NULL DEFAULT 0,
      allow_interactive_widgets INTEGER DEFAULT NULL,
      editorial_depth TEXT NOT NULL DEFAULT 'deep',
      custom_editorial_notes TEXT NOT NULL DEFAULT '',
      wishlist_json TEXT NOT NULL DEFAULT '[]',
      blocklist_json TEXT NOT NULL DEFAULT '[]',
      tracked_paths_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gazette_issues (
      id TEXT PRIMARY KEY,
      path_key TEXT NOT NULL,
      raw_path TEXT NOT NULL,
      issue_no INTEGER NOT NULL,
      supplement_index INTEGER NOT NULL DEFAULT 0,
      issue_label TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      narrative_stance TEXT NOT NULL DEFAULT 'independent',
      tone_style TEXT NOT NULL DEFAULT 'accessible',
      channel TEXT NOT NULL,
      model TEXT,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_gazette_issues_path_time
      ON gazette_issues(path_key, created_at DESC);
    CREATE TABLE IF NOT EXISTS gazette_reported_sources (
      path_key TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_key TEXT NOT NULL,
      size_bytes INTEGER,
      mtime_ms INTEGER,
      issue_id TEXT NOT NULL,
      reported_at INTEGER NOT NULL,
      PRIMARY KEY (path_key, source_kind, source_key)
    );
  `)
  const cols = queryAll(db, 'PRAGMA table_info(folder_configs)')
  if (!cols.some((c) => c && c.name === 'custom_columns_json')) {
    db.run("ALTER TABLE folder_configs ADD COLUMN custom_columns_json TEXT NOT NULL DEFAULT '[]'")
  }
  if (!cols.some((c) => c && c.name === 'refresh_on_open')) {
    db.run('ALTER TABLE folder_configs ADD COLUMN refresh_on_open INTEGER DEFAULT NULL')
  }
  if (!cols.some((c) => c && c.name === 'auto_enter_prism')) {
    db.run('ALTER TABLE folder_configs ADD COLUMN auto_enter_prism INTEGER DEFAULT NULL')
  }
  if (!cols.some((c) => c && c.name === 'lens_models_json')) {
    db.run("ALTER TABLE folder_configs ADD COLUMN lens_models_json TEXT NOT NULL DEFAULT '{}'")
  }
  if (!cols.some((c) => c && c.name === 'active_lens_id')) {
    db.run("ALTER TABLE folder_configs ADD COLUMN active_lens_id TEXT NOT NULL DEFAULT 'briefing'")
  }
  const usageCols = queryAll(db, 'PRAGMA table_info(token_usage_logs)')
  if (!usageCols.some((c) => c && c.name === 'lens_id')) {
    db.run("ALTER TABLE token_usage_logs ADD COLUMN lens_id TEXT NOT NULL DEFAULT 'briefing'")
  }
  const gazetteEdCols = queryAll(db, 'PRAGMA table_info(gazette_editorial_configs)')
  if (!gazetteEdCols.some((c) => c && c.name === 'allow_interactive_widgets')) {
    db.run('ALTER TABLE gazette_editorial_configs ADD COLUMN allow_interactive_widgets INTEGER DEFAULT NULL')
  }
  if (!gazetteEdCols.some((c) => c && c.name === 'editorial_depth')) {
    db.run("ALTER TABLE gazette_editorial_configs ADD COLUMN editorial_depth TEXT NOT NULL DEFAULT 'deep'")
  }
  if (!gazetteEdCols.some((c) => c && c.name === 'custom_editorial_notes')) {
    db.run("ALTER TABLE gazette_editorial_configs ADD COLUMN custom_editorial_notes TEXT NOT NULL DEFAULT ''")
  }
  const ts = now()
  const stmt = db.prepare(
    'INSERT OR IGNORE INTO semantic_presets (id, name, columns_json, is_builtin, updated_at) VALUES (?, ?, ?, 1, ?)',
  )
  try {
    for (const preset of BUILTIN_PRISM_PRESETS) {
      stmt.run([preset.id, preset.name, JSON.stringify(preset.columns), ts])
    }
  } finally {
    stmt.free()
  }
  // Gently upgrade unmodified legacy verbose builtin focusNotes to concise same-line editorial notes
  const legacyBuiltinColumns = [
    [
      'project',
      JSON.stringify([
        { title: '✅ 已达成 / 现有成果', focusNote: '聚焦已经落地的功能模块、定稿文档与可运行产出' },
        { title: '🔥 近期推进 / 核心变动', focusNote: '提炼最近修改文件与 Git 提交反映的主要工作重心' },
        { title: '🧭 待办路线 / 下一步', focusNote: '从路线图、TODO 与近期上下文中归纳下一步待推进事项' },
      ]),
    ],
    [
      'collection',
      JSON.stringify([
        { title: '📚 核心主题脉络', focusNote: '按主题归纳资料覆盖的知识范围与核心结论' },
        { title: '✨ 近期新增资料', focusNote: '重点说明近期新增或修订文档带来的新信息' },
        { title: '🎯 推荐导读入口', focusNote: '列出最适合优先阅读的入口文档与参考顺序' },
      ]),
    ],
    [
      'general',
      JSON.stringify([
        { title: '🗂️ 目录构成现状', focusNote: '概括子目录与主要文件类型的用途分布' },
        { title: '⏱️ 近期高频产出', focusNote: '说明近期集中新增或更新的重点内容' },
        { title: '📌 关键文件线索', focusNote: '指出说明文档、配置文件与重要产物位置' },
      ]),
    ],
  ]
  const migrateStmt = db.prepare(
    'UPDATE semantic_presets SET columns_json = ?, updated_at = ? WHERE id = ? AND is_builtin = 1 AND columns_json = ?',
  )
  try {
    for (const [presetId, legacyJson] of legacyBuiltinColumns) {
      const next = BUILTIN_PRISM_PRESETS.find((p) => p.id === presetId)
      if (next) {
        migrateStmt.run([JSON.stringify(next.columns), ts, presetId, legacyJson])
      }
    }
  } finally {
    migrateStmt.free()
  }
}

function initCacheSchema(db) {
  db.run(`
    CREATE TABLE IF NOT EXISTS folder_briefings (
      path_key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      archetype TEXT NOT NULL,
      preset_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      model TEXT,
      payload_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS folder_base_cache (
      path_key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      selection_hash TEXT NOT NULL,
      timeline_annotations_json TEXT NOT NULL,
      file_groups_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS folder_semantic_cache (
      path_key TEXT NOT NULL,
      preset_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      selection_hash TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      archetype TEXT NOT NULL,
      preset_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      model TEXT,
      headline TEXT NOT NULL,
      stage_label TEXT NOT NULL,
      sections_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (path_key, preset_key)
    );
  `)
}

export function createPrismStore(deps = {}) {
  const dataDir = String(deps.dataDir || '').trim()
  if (!dataDir) throw new Error('createPrismStore: dataDir 不能为空')
  const resolveCacheDir = typeof deps.getCacheDir === 'function' ? deps.getCacheDir : prismCacheDir
  const loadSqlModule = typeof deps.sqlLoader === 'function' ? deps.sqlLoader : loadSqlJs
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}

  let sqlEngine = null
  let mainDb = null
  let cacheDb = null
  let mainDbPath = ''
  let cacheDbPath = ''
  let initPromise = null
  let closed = false
  let writeSeq = 0
  let writeChain = Promise.resolve()

  async function atomicWriteDb(db, filePath) {
    const dir = path.dirname(filePath)
    await fsp.mkdir(dir, { recursive: true })
    const bytes = Buffer.from(db.export())
    writeSeq += 1
    const tempPath = `${filePath}.tmp.${process.pid}.${writeSeq}`
    await fsp.writeFile(tempPath, bytes)
    await fsp.rename(tempPath, filePath)
  }

  async function openDatabase(SQL, filePath, schemaInit, label) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true })
    let existing = null
    try {
      existing = await fsp.readFile(filePath)
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }

    if (existing && existing.length > 0) {
      let db = null
      try {
        db = new SQL.Database(existing)
        const check = queryOne(db, 'PRAGMA quick_check')
        const checkVal = check ? Object.values(check)[0] : ''
        if (String(checkVal).toLowerCase() !== 'ok') {
          throw new Error(`quick_check failed: ${checkVal}`)
        }
        schemaInit(db)
        return { db, recovered: false }
      } catch (error) {
        if (db) {
          try {
            db.close()
          } catch {
            /* ignore close error */
          }
        }
        const backup = `${filePath}.corrupt.${now()}`
        await fsp.rename(filePath, backup).catch(() => {})
        onLog({
          event: 'prism-db-corrupt-rebuilt',
          db: label,
          backup,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }

    const fresh = new SQL.Database()
    schemaInit(fresh)
    await atomicWriteDb(fresh, filePath)
    return { db: fresh, recovered: Boolean(existing && existing.length > 0) }
  }

  async function ensureReady() {
    if (closed) throw new Error('PrismStore 已关闭')
    if (mainDb && cacheDb) return
    if (initPromise) return initPromise
    initPromise = (async () => {
      const initSqlJs = await loadSqlModule()
      if (typeof initSqlJs !== 'function') {
        throw new Error('sql.js 初始化器不可用')
      }
      const wasmDir = resolveSqlWasmDir()
      sqlEngine = await initSqlJs(wasmDir ? { locateFile: (file) => path.join(wasmDir, file) } : undefined)

      mainDbPath = path.join(dataDir, 'prism', 'prism.db')
      const cacheRootDir = await resolveCacheDir()
      cacheDbPath = path.join(cacheRootDir, 'prism-cache.db')

      const mainRes = await openDatabase(sqlEngine, mainDbPath, (db) => initMainSchema(db, now), 'prism.db')
      mainDb = mainRes.db
      const cacheRes = await openDatabase(sqlEngine, cacheDbPath, (db) => initCacheSchema(db), 'prism-cache.db')
      cacheDb = cacheRes.db
    })()
    try {
      await initPromise
    } catch (error) {
      initPromise = null
      throw error
    }
  }

  function runSerializedWrite(task) {
    const next = writeChain.then(task, task)
    writeChain = next.catch(() => {})
    return next
  }

  function mapFolderConfig(row) {
    if (!row) return null
    const parsedCols = sanitizeColumns(safeJsonParse(row.custom_columns_json, []))
    const customColumns = parsedCols.length >= 2 ? parsedCols : []
    return {
      pathKey: String(row.path_key || ''),
      rawPath: String(row.raw_path || ''),
      excludedPaths: sanitizeStringArray(safeJsonParse(row.excluded_paths_json, [])),
      anchorPaths: sanitizeStringArray(safeJsonParse(row.anchor_paths_json, [])),
      includeGit: Number(row.include_git) !== 0,
      recentSampleCount: clampInt(row.recent_sample_count, 5, 0, 50),
      autoRefresh: Number(row.auto_refresh) === 1,
      cooldownSec: clampInt(row.cooldown_sec, 180, 15, 3600),
      presetId: String(row.preset_id || 'auto'),
      modelSpec: String(row.model_spec || ''),
      customColumns,
      refreshOnOpen:
        row.refresh_on_open === null || row.refresh_on_open === undefined ? null : Number(row.refresh_on_open) === 1,
      autoEnterPrism:
        row.auto_enter_prism === null || row.auto_enter_prism === undefined ? null : Number(row.auto_enter_prism) === 1,
      lensModels: sanitizeLensModels(safeJsonParse(row.lens_models_json, {})),
      activeLensId: sanitizeLensId(row.active_lens_id, 'briefing'),
      updatedAt: Number(row.updated_at) || 0,
    }
  }

  function mapPreset(row) {
    const cols = sanitizeColumns(safeJsonParse(row.columns_json, []))
    return {
      id: String(row.id || ''),
      name: String(row.name || ''),
      columns: cols,
      isBuiltin: Number(row.is_builtin) === 1,
      updatedAt: Number(row.updated_at) || 0,
    }
  }

  function mapUsageRow(row) {
    return {
      id: Number(row.id) || 0,
      createdAt: Number(row.created_at) || 0,
      pathKey: String(row.path_key || ''),
      rawPath: String(row.raw_path || ''),
      lensId: sanitizeLensId(row.lens_id, 'briefing'),
      channel: String(row.channel || ''),
      provider: row.provider == null ? null : String(row.provider),
      model: row.model == null ? null : String(row.model),
      uncachedInputTokens: nullableInt(row.uncached_input_tokens),
      cacheReadTokens: nullableInt(row.cache_read_tokens),
      outputTokens: nullableInt(row.output_tokens),
      totalTokens: nullableInt(row.total_tokens),
      durationMs: nullableInt(row.duration_ms),
      status: String(row.status || ''),
      errorCode: row.error_code == null ? null : String(row.error_code),
    }
  }

  function mapGazetteEditorialRow(row) {
    if (!row) return null
    const rawWidgets = row.allow_interactive_widgets
    const allowInteractiveWidgets = rawWidgets === null || rawWidgets === undefined ? null : Number(rawWidgets) === 1
    return {
      pathKey: String(row.path_key || ''),
      rawPath: String(row.raw_path || ''),
      mastheadTitle: String(row.masthead_title || '').trim(),
      narrativeStance: sanitizeGazetteStance(row.narrative_stance, 'independent'),
      toneStyle: sanitizeGazetteTone(row.tone_style, 'accessible'),
      autoPublish: Number(row.auto_publish) === 1,
      allowInteractiveWidgets,
      editorialDepth: sanitizeGazetteEditorialDepth(row.editorial_depth, 'deep'),
      customEditorialNotes: String(row.custom_editorial_notes || '')
        .trim()
        .slice(0, 1000),
      wishlist: sanitizeWishlist(safeJsonParse(row.wishlist_json, []), now),
      blocklist: sanitizeTextList(safeJsonParse(row.blocklist_json, []), 48, 120),
      trackedPaths: sanitizeStringArray(safeJsonParse(row.tracked_paths_json, [])),
      updatedAt: Number(row.updated_at) || 0,
    }
  }

  function mapGazetteIssueSummary(row) {
    if (!row) return null
    return {
      id: String(row.id || ''),
      pathKey: String(row.path_key || ''),
      rawPath: String(row.raw_path || ''),
      issueNo: Number(row.issue_no) || 1,
      supplementIndex: Number(row.supplement_index) || 0,
      issueLabel: String(row.issue_label || 'NO.01'),
      fingerprint: String(row.fingerprint || ''),
      narrativeStance: sanitizeGazetteStance(row.narrative_stance, 'independent'),
      toneStyle: sanitizeGazetteTone(row.tone_style, 'accessible'),
      channel: String(row.channel || ''),
      model: row.model == null ? null : String(row.model),
      createdAt: Number(row.created_at) || 0,
    }
  }

  function mapGazetteIssueRow(row) {
    if (!row) return null
    const payload = safeJsonParse(row.payload_json, null)
    if (!payload || typeof payload !== 'object') return null
    return Object.assign(mapGazetteIssueSummary(row), { payload })
  }

  function mapBriefingRow(row) {
    if (!row) return null
    const payload = safeJsonParse(row.payload_json, null)
    if (!payload || typeof payload !== 'object') return null
    return {
      pathKey: String(row.path_key || ''),
      fingerprint: String(row.fingerprint || ''),
      schemaVersion: Number(row.schema_version) || 1,
      archetype: String(row.archetype || 'general'),
      presetId: String(row.preset_id || 'auto'),
      channel: String(row.channel || ''),
      model: row.model == null ? null : String(row.model),
      payload,
      updatedAt: Number(row.updated_at) || 0,
    }
  }

  function mapBaseCacheRow(row) {
    if (!row) return null
    const timelineAnnotations = safeJsonParse(row.timeline_annotations_json, {})
    const fileGroups = safeJsonParse(row.file_groups_json, [])
    return {
      pathKey: String(row.path_key || ''),
      fingerprint: String(row.fingerprint || ''),
      selectionHash: String(row.selection_hash || ''),
      timelineAnnotations:
        timelineAnnotations && typeof timelineAnnotations === 'object' && !Array.isArray(timelineAnnotations)
          ? timelineAnnotations
          : {},
      fileGroups: Array.isArray(fileGroups) ? fileGroups : [],
      updatedAt: Number(row.updated_at) || 0,
    }
  }

  function mapSemanticCacheRow(row) {
    if (!row) return null
    const sections = safeJsonParse(row.sections_json, [])
    return {
      pathKey: String(row.path_key || ''),
      presetKey: String(row.preset_key || 'auto'),
      fingerprint: String(row.fingerprint || ''),
      selectionHash: String(row.selection_hash || ''),
      schemaVersion: Number(row.schema_version) || 1,
      archetype: String(row.archetype || 'general'),
      presetId: String(row.preset_id || 'auto'),
      channel: String(row.channel || ''),
      model: row.model == null ? null : String(row.model),
      headline: String(row.headline || ''),
      stageLabel: String(row.stage_label || ''),
      sections: Array.isArray(sections) ? sections : [],
      updatedAt: Number(row.updated_at) || 0,
    }
  }

  async function getFolderConfig(targetPath) {
    await ensureReady()
    const key = normalizePrismPathKey(targetPath)
    if (!key) return null
    const row = queryOne(mainDb, 'SELECT * FROM folder_configs WHERE path_key = ?', [key])
    return mapFolderConfig(row)
  }

  async function saveFolderConfig(targetPath, patch = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const key = normalizePrismPathKey(targetPath)
      if (!key) throw new Error('无效目录路径')
      const prev = mapFolderConfig(queryOne(mainDb, 'SELECT * FROM folder_configs WHERE path_key = ?', [key]))
      const rawPath = String((patch && patch.rawPath) || targetPath || (prev && prev.rawPath) || '')
      const excludedPaths =
        patch && Array.isArray(patch.excludedPaths)
          ? sanitizeStringArray(patch.excludedPaths)
          : prev
            ? prev.excludedPaths
            : []
      const anchorPaths =
        patch && Array.isArray(patch.anchorPaths)
          ? sanitizeStringArray(patch.anchorPaths)
          : prev
            ? prev.anchorPaths
            : []
      const includeGit =
        patch && typeof patch.includeGit === 'boolean' ? patch.includeGit : prev ? prev.includeGit : true
      const recentSampleCount =
        patch && patch.recentSampleCount !== undefined
          ? clampInt(patch.recentSampleCount, 5, 0, 50)
          : prev
            ? prev.recentSampleCount
            : 5
      const autoRefresh =
        patch && typeof patch.autoRefresh === 'boolean' ? patch.autoRefresh : prev ? prev.autoRefresh : false
      const cooldownSec =
        patch && patch.cooldownSec !== undefined
          ? clampInt(patch.cooldownSec, 180, 15, 3600)
          : prev
            ? prev.cooldownSec
            : 180
      const presetId =
        patch && typeof patch.presetId === 'string' && patch.presetId.trim()
          ? patch.presetId.trim()
          : prev
            ? prev.presetId
            : 'auto'
      const modelSpec =
        patch && typeof patch.modelSpec === 'string' ? patch.modelSpec.trim() : prev ? prev.modelSpec : ''
      let customColumns = prev && Array.isArray(prev.customColumns) ? prev.customColumns : []
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'customColumns') && patch.customColumns !== undefined) {
        if (patch.customColumns === null || (Array.isArray(patch.customColumns) && patch.customColumns.length === 0)) {
          customColumns = []
        } else {
          const sanitizedCols = sanitizeColumns(patch.customColumns)
          if (sanitizedCols.length < 2 || sanitizedCols.length > 4) {
            throw new Error('自定义语义栏目需要 2～4 个有效栏目')
          }
          customColumns = sanitizedCols
        }
      }
      let refreshOnOpen = prev && typeof prev.refreshOnOpen === 'boolean' ? prev.refreshOnOpen : null
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'refreshOnOpen') && patch.refreshOnOpen !== undefined) {
        refreshOnOpen = patch.refreshOnOpen === null ? null : Boolean(patch.refreshOnOpen)
      }
      let autoEnterPrism = prev && typeof prev.autoEnterPrism === 'boolean' ? prev.autoEnterPrism : null
      if (
        patch &&
        Object.prototype.hasOwnProperty.call(patch, 'autoEnterPrism') &&
        patch.autoEnterPrism !== undefined
      ) {
        autoEnterPrism = patch.autoEnterPrism === null ? null : Boolean(patch.autoEnterPrism)
      }
      let lensModels = prev && prev.lensModels ? Object.assign({}, prev.lensModels) : {}
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'lensModels') && patch.lensModels !== undefined) {
        lensModels = sanitizeLensModels(patch.lensModels)
      }
      const activeLensId =
        patch && typeof patch.activeLensId === 'string' && patch.activeLensId.trim()
          ? sanitizeLensId(patch.activeLensId, 'briefing')
          : prev
            ? sanitizeLensId(prev.activeLensId, 'briefing')
            : 'briefing'
      const updatedAt = now()

      mainDb.run(
        `INSERT INTO folder_configs (
          path_key, raw_path, excluded_paths_json, anchor_paths_json,
          include_git, recent_sample_count, auto_refresh, cooldown_sec,
          preset_id, model_spec, custom_columns_json, refresh_on_open, auto_enter_prism,
          lens_models_json, active_lens_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path_key) DO UPDATE SET
          raw_path = excluded.raw_path,
          excluded_paths_json = excluded.excluded_paths_json,
          anchor_paths_json = excluded.anchor_paths_json,
          include_git = excluded.include_git,
          recent_sample_count = excluded.recent_sample_count,
          auto_refresh = excluded.auto_refresh,
          cooldown_sec = excluded.cooldown_sec,
          preset_id = excluded.preset_id,
          model_spec = excluded.model_spec,
          custom_columns_json = excluded.custom_columns_json,
          refresh_on_open = excluded.refresh_on_open,
          auto_enter_prism = excluded.auto_enter_prism,
          lens_models_json = excluded.lens_models_json,
          active_lens_id = excluded.active_lens_id,
          updated_at = excluded.updated_at`,
        [
          key,
          rawPath,
          JSON.stringify(excludedPaths),
          JSON.stringify(anchorPaths),
          includeGit ? 1 : 0,
          recentSampleCount,
          autoRefresh ? 1 : 0,
          cooldownSec,
          presetId,
          modelSpec,
          JSON.stringify(customColumns),
          refreshOnOpen === null ? null : refreshOnOpen ? 1 : 0,
          autoEnterPrism === null ? null : autoEnterPrism ? 1 : 0,
          JSON.stringify(lensModels),
          activeLensId,
          updatedAt,
        ],
      )
      await atomicWriteDb(mainDb, mainDbPath)
      return getFolderConfig(targetPath)
    })
  }

  function mapGlobalSettingsRow(row) {
    const parsed = row ? safeJsonParse(row.value_json, {}) : {}
    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    return {
      modelSpec: typeof obj.modelSpec === 'string' ? obj.modelSpec.trim() : '',
      refreshOnOpen: obj.refreshOnOpen === true,
      autoEnterPrism: obj.autoEnterPrism === true,
      lensModels: sanitizeLensModels(obj.lensModels),
      gazetteGlobalBlocklist: sanitizeTextList(obj.gazetteGlobalBlocklist, 48, 120),
    }
  }

  async function getGlobalSettings() {
    await ensureReady()
    const row = queryOne(mainDb, 'SELECT value_json FROM prism_global_settings WHERE key = ?', ['default'])
    return mapGlobalSettingsRow(row)
  }

  async function saveGlobalSettings(patch = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const row = queryOne(mainDb, 'SELECT value_json FROM prism_global_settings WHERE key = ?', ['default'])
      const prev = mapGlobalSettingsRow(row)
      const next = {
        modelSpec: patch && typeof patch.modelSpec === 'string' ? patch.modelSpec.trim() : prev.modelSpec,
        refreshOnOpen:
          patch && typeof patch.refreshOnOpen === 'boolean' ? patch.refreshOnOpen : prev.refreshOnOpen === true,
        autoEnterPrism:
          patch && typeof patch.autoEnterPrism === 'boolean' ? patch.autoEnterPrism : prev.autoEnterPrism === true,
        lensModels:
          patch && Object.prototype.hasOwnProperty.call(patch, 'lensModels') && patch.lensModels !== undefined
            ? sanitizeLensModels(patch.lensModels)
            : prev.lensModels,
        gazetteGlobalBlocklist:
          patch &&
          Object.prototype.hasOwnProperty.call(patch, 'gazetteGlobalBlocklist') &&
          patch.gazetteGlobalBlocklist !== undefined
            ? sanitizeTextList(patch.gazetteGlobalBlocklist, 48, 120)
            : prev.gazetteGlobalBlocklist,
      }
      const updatedAt = now()
      mainDb.run(
        `INSERT INTO prism_global_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
        ['default', JSON.stringify(next), updatedAt],
      )
      await atomicWriteDb(mainDb, mainDbPath)
      return next
    })
  }

  async function listAutoEnterPathKeys() {
    await ensureReady()
    const global = mapGlobalSettingsRow(
      queryOne(mainDb, 'SELECT value_json FROM prism_global_settings WHERE key = ?', ['default']),
    )
    const enabled = new Set()
    const disabled = new Set()
    for (const row of queryAll(mainDb, 'SELECT path_key, auto_enter_prism FROM folder_configs')) {
      const k = String((row && row.path_key) || '')
      if (!k) continue
      if (row.auto_enter_prism === 1) {
        enabled.add(k)
      } else if (row.auto_enter_prism === 0) {
        disabled.add(k)
      } else if (global.autoEnterPrism === true) {
        enabled.add(k)
      }
    }
    if (global.autoEnterPrism === true) {
      for (const row of queryAll(cacheDb, 'SELECT path_key FROM folder_briefings')) {
        const k = String((row && row.path_key) || '')
        if (k && !disabled.has(k)) enabled.add(k)
      }
      for (const row of queryAll(cacheDb, 'SELECT path_key FROM folder_base_cache')) {
        const k = String((row && row.path_key) || '')
        if (k && !disabled.has(k)) enabled.add(k)
      }
      for (const row of queryAll(mainDb, 'SELECT DISTINCT path_key FROM gazette_issues')) {
        const k = String((row && row.path_key) || '')
        if (k && !disabled.has(k)) enabled.add(k)
      }
    }
    return Array.from(enabled).sort()
  }

  async function listAutoEnterDisabledPathKeys() {
    await ensureReady()
    const out = []
    for (const row of queryAll(mainDb, 'SELECT path_key, auto_enter_prism FROM folder_configs')) {
      const k = String((row && row.path_key) || '')
      if (k && row.auto_enter_prism === 0) out.push(k)
    }
    return out.sort()
  }

  function readPrismHistoryRows(limit = 10) {
    const safeLimit = clampInt(limit, 10, 1, 50)
    const rows = queryAll(
      mainDb,
      'SELECT path_key, raw_path, last_opened_at FROM prism_history ORDER BY last_opened_at DESC, path_key ASC LIMIT ?',
      [safeLimit],
    )
    return rows.map((row) => ({
      pathKey: String(row.path_key || ''),
      rawPath: String(row.raw_path || ''),
      lastOpenedAt: Number(row.last_opened_at) || 0,
    }))
  }

  async function listPrismHistory(limit = 10) {
    await ensureReady()
    return readPrismHistoryRows(limit)
  }

  async function recordPrismHistory(targetPath, maxKeep = 20) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const trimmed = String(targetPath || '').trim()
      const key = normalizePrismPathKey(trimmed)
      if (!key) return readPrismHistoryRows(10)
      let rawPath = trimmed
      try {
        rawPath = path.resolve(trimmed)
      } catch {
        rawPath = trimmed
      }
      const openedAt = now()
      mainDb.run(
        `INSERT INTO prism_history (path_key, raw_path, last_opened_at)
         VALUES (?, ?, ?)
         ON CONFLICT(path_key) DO UPDATE SET
           raw_path = excluded.raw_path,
           last_opened_at = excluded.last_opened_at`,
        [key, rawPath, openedAt],
      )
      const keep = clampInt(maxKeep, 20, 1, 100)
      mainDb.run(
        `DELETE FROM prism_history
         WHERE path_key NOT IN (
           SELECT path_key FROM prism_history ORDER BY last_opened_at DESC, path_key ASC LIMIT ?
         )`,
        [keep],
      )
      await atomicWriteDb(mainDb, mainDbPath)
      return readPrismHistoryRows(10)
    })
  }

  async function removePrismHistory(targetPath) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const key = normalizePrismPathKey(targetPath)
      if (key) {
        mainDb.run('DELETE FROM prism_history WHERE path_key = ?', [key])
        await atomicWriteDb(mainDb, mainDbPath)
      }
      return readPrismHistoryRows(10)
    })
  }

  async function clearPrismHistory() {
    return runSerializedWrite(async () => {
      await ensureReady()
      mainDb.run('DELETE FROM prism_history')
      await atomicWriteDb(mainDb, mainDbPath)
      return []
    })
  }

  async function listConfiguredPathKeys() {
    await ensureReady()
    const keys = new Set()
    for (const row of queryAll(mainDb, 'SELECT path_key FROM folder_configs')) {
      if (row && row.path_key) keys.add(String(row.path_key))
    }
    for (const row of queryAll(cacheDb, 'SELECT path_key FROM folder_briefings')) {
      if (row && row.path_key) keys.add(String(row.path_key))
    }
    for (const row of queryAll(mainDb, 'SELECT DISTINCT path_key FROM gazette_issues')) {
      if (row && row.path_key) keys.add(String(row.path_key))
    }
    for (const row of queryAll(mainDb, 'SELECT path_key FROM gazette_editorial_configs')) {
      if (row && row.path_key) keys.add(String(row.path_key))
    }
    return Array.from(keys).sort()
  }

  async function listAppliedLensesByPathKey() {
    await ensureReady()
    const briefingCacheKeys = new Set()
    for (const row of queryAll(cacheDb, 'SELECT path_key FROM folder_briefings')) {
      if (row && row.path_key) briefingCacheKeys.add(String(row.path_key))
    }
    for (const row of queryAll(cacheDb, 'SELECT DISTINCT path_key FROM folder_semantic_cache')) {
      if (row && row.path_key) briefingCacheKeys.add(String(row.path_key))
    }
    const gazetteKeys = new Set()
    for (const row of queryAll(mainDb, 'SELECT DISTINCT path_key FROM gazette_issues')) {
      if (row && row.path_key) gazetteKeys.add(String(row.path_key))
    }
    for (const row of queryAll(mainDb, 'SELECT path_key FROM gazette_editorial_configs')) {
      if (row && row.path_key) gazetteKeys.add(String(row.path_key))
    }
    const folderConfigByKey = new Map()
    for (const row of queryAll(mainDb, 'SELECT path_key, active_lens_id FROM folder_configs')) {
      if (row && row.path_key) {
        const rawActive = row.active_lens_id == null ? 'briefing' : String(row.active_lens_id).trim().toLowerCase()
        folderConfigByKey.set(String(row.path_key), rawActive)
      }
    }

    const allKeys = new Set([...briefingCacheKeys, ...gazetteKeys, ...folderConfigByKey.keys()])
    const out = {}
    for (const key of Array.from(allKeys).sort()) {
      const hasGazette = gazetteKeys.has(key)
      const cfgActive = folderConfigByKey.get(key)
      const hasBriefing =
        briefingCacheKeys.has(key) || (folderConfigByKey.has(key) && !hasGazette && cfgActive === 'briefing')
      const lenses = []
      if (hasBriefing) lenses.push('briefing')
      if (hasGazette) lenses.push('gazette')
      if (lenses.length > 0) out[key] = lenses
    }
    return out
  }

  async function resetLensState(targetPath, lensId = 'briefing') {
    return runSerializedWrite(async () => {
      await ensureReady()
      const key = normalizePrismPathKey(targetPath)
      const cleanLens = sanitizeLensId(lensId, 'briefing')
      if (!key) return { ok: false, error: '无效目录路径', pathKey: '', lensId: cleanLens }
      if (cleanLens === 'gazette') {
        mainDb.run('DELETE FROM gazette_editorial_configs WHERE path_key = ?', [key])
        mainDb.run('DELETE FROM gazette_issues WHERE path_key = ?', [key])
        mainDb.run('DELETE FROM gazette_reported_sources WHERE path_key = ?', [key])
        const hasBriefCache = Boolean(
          queryOne(cacheDb, 'SELECT 1 AS ok FROM folder_briefings WHERE path_key = ?', [key]) ||
          queryOne(cacheDb, 'SELECT 1 AS ok FROM folder_semantic_cache WHERE path_key = ? LIMIT 1', [key]),
        )
        const cfgRow = queryOne(mainDb, 'SELECT active_lens_id FROM folder_configs WHERE path_key = ?', [key])
        if (cfgRow) {
          const curActive = String(cfgRow.active_lens_id || '')
            .trim()
            .toLowerCase()
          if (curActive === 'gazette') {
            mainDb.run('UPDATE folder_configs SET active_lens_id = ?, updated_at = ? WHERE path_key = ?', [
              hasBriefCache ? 'briefing' : '',
              now(),
              key,
            ])
          }
        }
        await atomicWriteDb(mainDb, mainDbPath)
        return { ok: true, pathKey: key, lensId: cleanLens }
      }
      if (cleanLens === 'briefing') {
        cacheDb.run('DELETE FROM folder_briefings WHERE path_key = ?', [key])
        cacheDb.run('DELETE FROM folder_base_cache WHERE path_key = ?', [key])
        cacheDb.run('DELETE FROM folder_semantic_cache WHERE path_key = ?', [key])
        await atomicWriteDb(cacheDb, cacheDbPath)
        const cfgRow = queryOne(mainDb, 'SELECT path_key FROM folder_configs WHERE path_key = ?', [key])
        if (cfgRow) {
          const hasGazette = Boolean(
            queryOne(mainDb, 'SELECT 1 AS ok FROM gazette_issues WHERE path_key = ? LIMIT 1', [key]) ||
            queryOne(mainDb, 'SELECT 1 AS ok FROM gazette_editorial_configs WHERE path_key = ?', [key]),
          )
          mainDb.run(
            `UPDATE folder_configs
             SET preset_id = 'auto', custom_columns_json = '[]', active_lens_id = ?, updated_at = ?
             WHERE path_key = ?`,
            [hasGazette ? 'gazette' : '', now(), key],
          )
          await atomicWriteDb(mainDb, mainDbPath)
        }
        return { ok: true, pathKey: key, lensId: cleanLens }
      }
      return { ok: false, error: `未知透镜: ${cleanLens}`, pathKey: key, lensId: cleanLens }
    })
  }

  async function resetFolderState(targetPath) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const key = normalizePrismPathKey(targetPath)
      if (!key) return { ok: false, error: '无效目录路径' }
      mainDb.run('DELETE FROM folder_configs WHERE path_key = ?', [key])
      mainDb.run('DELETE FROM prism_history WHERE path_key = ?', [key])
      mainDb.run('DELETE FROM gazette_editorial_configs WHERE path_key = ?', [key])
      mainDb.run('DELETE FROM gazette_issues WHERE path_key = ?', [key])
      mainDb.run('DELETE FROM gazette_reported_sources WHERE path_key = ?', [key])
      await atomicWriteDb(mainDb, mainDbPath)
      cacheDb.run('DELETE FROM folder_briefings WHERE path_key = ?', [key])
      cacheDb.run('DELETE FROM folder_base_cache WHERE path_key = ?', [key])
      cacheDb.run('DELETE FROM folder_semantic_cache WHERE path_key = ?', [key])
      await atomicWriteDb(cacheDb, cacheDbPath)
      return { ok: true, pathKey: key }
    })
  }

  async function getGazetteEditorialConfig(targetPath) {
    await ensureReady()
    const key = normalizePrismPathKey(targetPath)
    if (!key) return null
    const row = queryOne(mainDb, 'SELECT * FROM gazette_editorial_configs WHERE path_key = ?', [key])
    return mapGazetteEditorialRow(row)
  }

  async function saveGazetteEditorialConfig(targetPath, patch = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const key = normalizePrismPathKey(targetPath)
      if (!key) throw new Error('无效目录路径')
      const prev = mapGazetteEditorialRow(
        queryOne(mainDb, 'SELECT * FROM gazette_editorial_configs WHERE path_key = ?', [key]),
      )
      const rawPath = String((patch && patch.rawPath) || targetPath || (prev && prev.rawPath) || '')
      const mastheadTitle =
        patch && typeof patch.mastheadTitle === 'string'
          ? patch.mastheadTitle.trim().slice(0, 64)
          : prev
            ? prev.mastheadTitle
            : ''
      const narrativeStance =
        patch && typeof patch.narrativeStance === 'string'
          ? sanitizeGazetteStance(patch.narrativeStance, prev ? prev.narrativeStance : 'independent')
          : prev
            ? prev.narrativeStance
            : 'independent'
      const toneStyle =
        patch && typeof patch.toneStyle === 'string'
          ? sanitizeGazetteTone(patch.toneStyle, prev ? prev.toneStyle : 'accessible')
          : prev
            ? prev.toneStyle
            : 'accessible'
      const autoPublish =
        patch && typeof patch.autoPublish === 'boolean' ? patch.autoPublish : prev ? prev.autoPublish : false
      let allowInteractiveWidgets = prev ? prev.allowInteractiveWidgets : null
      if (
        patch &&
        Object.prototype.hasOwnProperty.call(patch, 'allowInteractiveWidgets') &&
        patch.allowInteractiveWidgets !== undefined
      ) {
        allowInteractiveWidgets = patch.allowInteractiveWidgets === null ? null : Boolean(patch.allowInteractiveWidgets)
      }
      const editorialDepth =
        patch && typeof patch.editorialDepth === 'string'
          ? sanitizeGazetteEditorialDepth(patch.editorialDepth, prev ? prev.editorialDepth : 'deep')
          : prev
            ? prev.editorialDepth
            : 'deep'
      const customEditorialNotes =
        patch && typeof patch.customEditorialNotes === 'string'
          ? patch.customEditorialNotes.trim().slice(0, 1000)
          : prev
            ? prev.customEditorialNotes
            : ''
      const wishlist =
        patch && Object.prototype.hasOwnProperty.call(patch, 'wishlist') && patch.wishlist !== undefined
          ? sanitizeWishlist(patch.wishlist, now)
          : prev
            ? prev.wishlist
            : []
      const blocklist =
        patch && Object.prototype.hasOwnProperty.call(patch, 'blocklist') && patch.blocklist !== undefined
          ? sanitizeTextList(patch.blocklist, 48, 120)
          : prev
            ? prev.blocklist
            : []
      const trackedPaths =
        patch && Object.prototype.hasOwnProperty.call(patch, 'trackedPaths') && patch.trackedPaths !== undefined
          ? sanitizeStringArray(patch.trackedPaths).slice(0, 64)
          : prev
            ? prev.trackedPaths
            : []
      const updatedAt = now()

      mainDb.run(
        `INSERT INTO gazette_editorial_configs (
          path_key, raw_path, masthead_title, narrative_stance, tone_style,
          auto_publish, allow_interactive_widgets, editorial_depth, custom_editorial_notes,
          wishlist_json, blocklist_json, tracked_paths_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path_key) DO UPDATE SET
          raw_path = excluded.raw_path,
          masthead_title = excluded.masthead_title,
          narrative_stance = excluded.narrative_stance,
          tone_style = excluded.tone_style,
          auto_publish = excluded.auto_publish,
          allow_interactive_widgets = excluded.allow_interactive_widgets,
          editorial_depth = excluded.editorial_depth,
          custom_editorial_notes = excluded.custom_editorial_notes,
          wishlist_json = excluded.wishlist_json,
          blocklist_json = excluded.blocklist_json,
          tracked_paths_json = excluded.tracked_paths_json,
          updated_at = excluded.updated_at`,
        [
          key,
          rawPath,
          mastheadTitle,
          narrativeStance,
          toneStyle,
          autoPublish ? 1 : 0,
          allowInteractiveWidgets === null ? null : allowInteractiveWidgets ? 1 : 0,
          editorialDepth,
          customEditorialNotes,
          JSON.stringify(wishlist),
          JSON.stringify(blocklist),
          JSON.stringify(trackedPaths),
          updatedAt,
        ],
      )
      await atomicWriteDb(mainDb, mainDbPath)
      return getGazetteEditorialConfig(targetPath)
    })
  }

  async function saveGazetteIssue(input = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const rawPath = String(input.rawPath || input.path || '').trim()
      const key = normalizePrismPathKey(input.pathKey || rawPath)
      if (!key) throw new Error('无效目录路径')
      const createdAt = Number.isFinite(Number(input.createdAt)) ? Math.round(Number(input.createdAt)) : now()
      const issueNo = clampInt(input.issueNo, 1, 1, 999999)
      const supplementIndex = clampInt(input.supplementIndex, 0, 0, 99)
      const defaultLabel =
        supplementIndex === 0
          ? `NO.${String(issueNo).padStart(2, '0')}`
          : supplementIndex === 1
            ? `NO.${String(issueNo).padStart(2, '0')} · 增刊`
            : `NO.${String(issueNo).padStart(2, '0')} · 增刊 ${String.fromCharCode(64 + supplementIndex)}`
      const issueLabel = String(input.issueLabel || defaultLabel)
        .trim()
        .slice(0, 40)
      const id = String(input.id || '').trim() || `gz-${issueNo}-${supplementIndex}-${crypto.randomUUID().slice(0, 8)}`
      const fingerprint = String(input.fingerprint || '')
      const narrativeStance = sanitizeGazetteStance(input.narrativeStance, 'independent')
      const toneStyle = sanitizeGazetteTone(input.toneStyle, 'accessible')
      const channel = String(input.channel || 'llm.stream')
      const model = input.model == null ? null : String(input.model)
      const payloadJson = JSON.stringify(input.payload || {})

      mainDb.run(
        `INSERT INTO gazette_issues (
          id, path_key, raw_path, issue_no, supplement_index, issue_label,
          fingerprint, narrative_stance, tone_style, channel, model, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          raw_path = excluded.raw_path,
          issue_no = excluded.issue_no,
          supplement_index = excluded.supplement_index,
          issue_label = excluded.issue_label,
          fingerprint = excluded.fingerprint,
          narrative_stance = excluded.narrative_stance,
          tone_style = excluded.tone_style,
          channel = excluded.channel,
          model = excluded.model,
          payload_json = excluded.payload_json,
          created_at = excluded.created_at`,
        [
          id,
          key,
          rawPath || key,
          issueNo,
          supplementIndex,
          issueLabel,
          fingerprint,
          narrativeStance,
          toneStyle,
          channel,
          model,
          payloadJson,
          createdAt,
        ],
      )

      const keepLimit = clampInt(input.maxRetainedIssues, GAZETTE_MAX_RETAINED_ISSUES, 1, 50)
      mainDb.run(
        `DELETE FROM gazette_issues
         WHERE path_key = ?
           AND id NOT IN (
             SELECT id FROM gazette_issues
             WHERE path_key = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?
           )`,
        [key, key, keepLimit],
      )

      const reportedFiles = Array.isArray(input.reportedFiles) ? input.reportedFiles : []
      if (reportedFiles.length > 0) {
        const stmt = mainDb.prepare(
          `INSERT INTO gazette_reported_sources (
            path_key, source_kind, source_key, size_bytes, mtime_ms, issue_id, reported_at
          ) VALUES (?, 'file', ?, ?, ?, ?, ?)
          ON CONFLICT(path_key, source_kind, source_key) DO UPDATE SET
            size_bytes = excluded.size_bytes,
            mtime_ms = excluded.mtime_ms,
            issue_id = excluded.issue_id,
            reported_at = excluded.reported_at`,
        )
        try {
          for (const item of reportedFiles) {
            if (!item || !item.relPath) continue
            const relKey = String(item.relPath)
              .trim()
              .replace(/\\/g, '/')
              .replace(/^\/+|\/+$/g, '')
              .toLowerCase()
            if (!relKey) continue
            stmt.run([
              key,
              relKey,
              nullableInt(item.sizeBytes),
              nullableInt(item.mtimeMs != null ? Math.round(Number(item.mtimeMs)) : null),
              id,
              createdAt,
            ])
          }
        } finally {
          stmt.free()
        }
      }

      const reportedCommits = Array.isArray(input.reportedCommits) ? input.reportedCommits : []
      if (reportedCommits.length > 0) {
        const stmt = mainDb.prepare(
          `INSERT INTO gazette_reported_sources (
            path_key, source_kind, source_key, size_bytes, mtime_ms, issue_id, reported_at
          ) VALUES (?, 'commit', ?, NULL, NULL, ?, ?)
          ON CONFLICT(path_key, source_kind, source_key) DO UPDATE SET
            issue_id = excluded.issue_id,
            reported_at = excluded.reported_at`,
        )
        try {
          for (const rawSha of reportedCommits) {
            const sha = String(rawSha || '')
              .trim()
              .toLowerCase()
            if (!sha) continue
            stmt.run([key, sha, id, createdAt])
          }
        } finally {
          stmt.free()
        }
      }

      const consumedIds = Array.isArray(input.consumedWishlistIds)
        ? new Set(input.consumedWishlistIds.map((v) => String(v || '').trim()).filter(Boolean))
        : null
      if (consumedIds && consumedIds.size > 0) {
        const edRow = queryOne(mainDb, 'SELECT * FROM gazette_editorial_configs WHERE path_key = ?', [key])
        if (edRow) {
          const parsedEd = mapGazetteEditorialRow(edRow)
          const remaining = parsedEd.wishlist.filter((w) => w.persistent === true || !consumedIds.has(w.id))
          if (remaining.length !== parsedEd.wishlist.length) {
            mainDb.run('UPDATE gazette_editorial_configs SET wishlist_json = ?, updated_at = ? WHERE path_key = ?', [
              JSON.stringify(remaining),
              createdAt,
              key,
            ])
          }
        }
      }

      await atomicWriteDb(mainDb, mainDbPath)
      const saved = queryOne(mainDb, 'SELECT * FROM gazette_issues WHERE id = ?', [id])
      return mapGazetteIssueRow(saved)
    })
  }

  async function listGazetteIssues(targetPath, limit = GAZETTE_MAX_RETAINED_ISSUES) {
    await ensureReady()
    const key = normalizePrismPathKey(targetPath)
    if (!key) return []
    const safeLimit = clampInt(limit, GAZETTE_MAX_RETAINED_ISSUES, 1, 50)
    const rows = queryAll(
      mainDb,
      `SELECT id, path_key, raw_path, issue_no, supplement_index, issue_label,
              fingerprint, narrative_stance, tone_style, channel, model, created_at
       FROM gazette_issues
       WHERE path_key = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      [key, safeLimit],
    )
    return rows.map(mapGazetteIssueSummary)
  }

  async function getGazetteIssue(targetPath, issueId = '') {
    await ensureReady()
    const key = normalizePrismPathKey(targetPath)
    if (!key) return null
    const cleanId = String(issueId || '').trim()
    const row = cleanId
      ? queryOne(mainDb, 'SELECT * FROM gazette_issues WHERE path_key = ? AND id = ?', [key, cleanId])
      : queryOne(mainDb, 'SELECT * FROM gazette_issues WHERE path_key = ? ORDER BY created_at DESC, id DESC LIMIT 1', [
          key,
        ])
    return mapGazetteIssueRow(row)
  }

  async function listGazetteReportedSources(targetPath) {
    await ensureReady()
    const key = normalizePrismPathKey(targetPath)
    if (!key) return { files: {}, commits: [] }
    const rows = queryAll(
      mainDb,
      'SELECT source_kind, source_key, size_bytes, mtime_ms, issue_id, reported_at FROM gazette_reported_sources WHERE path_key = ?',
      [key],
    )
    const files = {}
    const commits = []
    for (const row of rows) {
      if (!row || !row.source_key) continue
      if (row.source_kind === 'file') {
        files[String(row.source_key)] = {
          sizeBytes: nullableInt(row.size_bytes),
          mtimeMs: nullableInt(row.mtime_ms),
          issueId: String(row.issue_id || ''),
          reportedAt: Number(row.reported_at) || 0,
        }
      } else if (row.source_kind === 'commit') {
        commits.push(String(row.source_key))
      }
    }
    return { files, commits: commits.sort() }
  }

  async function listPresets() {
    await ensureReady()
    const rows = queryAll(mainDb, 'SELECT * FROM semantic_presets ORDER BY is_builtin DESC, updated_at ASC, id ASC')
    return rows.map(mapPreset)
  }

  async function savePreset(input = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const id = String(input.id || '').trim() || `custom-${now()}`
      const name = String(input.name || '')
        .trim()
        .slice(0, 48)
      if (!name) throw new Error('预设名称不能为空')
      const columns = sanitizeColumns(input.columns)
      if (columns.length < 2 || columns.length > 4) {
        throw new Error('自定义语义预设需要 2～4 个有效栏目')
      }
      const existing = queryOne(mainDb, 'SELECT is_builtin FROM semantic_presets WHERE id = ?', [id])
      const isBuiltin = existing ? Number(existing.is_builtin) : 0
      const updatedAt = now()
      mainDb.run(
        `INSERT INTO semantic_presets (id, name, columns_json, is_builtin, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           columns_json = excluded.columns_json,
           updated_at = excluded.updated_at`,
        [id, name, JSON.stringify(columns), isBuiltin, updatedAt],
      )
      await atomicWriteDb(mainDb, mainDbPath)
      return mapPreset(queryOne(mainDb, 'SELECT * FROM semantic_presets WHERE id = ?', [id]))
    })
  }

  async function deletePreset(id) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const targetId = String(id || '').trim()
      if (!targetId) return { ok: false, error: '预设 ID 为空' }
      const existing = queryOne(mainDb, 'SELECT is_builtin FROM semantic_presets WHERE id = ?', [targetId])
      if (!existing) return { ok: false, error: '预设不存在' }
      if (Number(existing.is_builtin) === 1) return { ok: false, error: '内置预设不可删除' }
      mainDb.run('DELETE FROM semantic_presets WHERE id = ?', [targetId])
      await atomicWriteDb(mainDb, mainDbPath)
      return { ok: true, id: targetId }
    })
  }

  async function appendTokenUsage(entry = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const rawPath = String(entry.rawPath || entry.path || '')
      const pathKey = normalizePrismPathKey(entry.pathKey || rawPath)
      const lensId = sanitizeLensId(entry.lensId, 'briefing')
      const createdAt = Number.isFinite(Number(entry.createdAt)) ? Math.round(Number(entry.createdAt)) : now()
      const channel = String(entry.channel || 'llm.stream')
      const provider = entry.provider == null ? null : String(entry.provider)
      const model = entry.model == null ? null : String(entry.model)
      const uncached = nullableInt(entry.uncachedInputTokens)
      const cacheRead = nullableInt(entry.cacheReadTokens)
      const output = nullableInt(entry.outputTokens)
      const total = nullableInt(entry.totalTokens)
      const durationMs = nullableInt(entry.durationMs)
      const status = String(entry.status || 'ok')
      const errorCode = entry.errorCode == null ? null : String(entry.errorCode)

      mainDb.run(
        `INSERT INTO token_usage_logs (
          created_at, path_key, raw_path, lens_id, channel, provider, model,
          uncached_input_tokens, cache_read_tokens, output_tokens, total_tokens,
          duration_ms, status, error_code
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          createdAt,
          pathKey,
          rawPath,
          lensId,
          channel,
          provider,
          model,
          uncached,
          cacheRead,
          output,
          total,
          durationMs,
          status,
          errorCode,
        ],
      )
      const idRow = queryOne(mainDb, 'SELECT last_insert_rowid() AS id')
      await atomicWriteDb(mainDb, mainDbPath)
      const inserted = idRow ? queryOne(mainDb, 'SELECT * FROM token_usage_logs WHERE id = ?', [idRow.id]) : null
      return inserted ? mapUsageRow(inserted) : null
    })
  }

  async function listTokenUsage(options = {}) {
    await ensureReady()
    const limit = clampInt(options.limit, 100, 1, 500)
    const pathFilter = options.path ? normalizePrismPathKey(options.path) : ''
    const lensFilter =
      options.lensId && String(options.lensId).trim() && String(options.lensId).trim().toLowerCase() !== 'all'
        ? sanitizeLensId(options.lensId, '')
        : ''
    const where = []
    const params = []
    if (pathFilter) {
      where.push('path_key = ?')
      params.push(pathFilter)
    }
    if (lensFilter) {
      where.push('lens_id = ?')
      params.push(lensFilter)
    }
    if (options.sinceMs && Number.isFinite(Number(options.sinceMs))) {
      where.push('created_at >= ?')
      params.push(Math.round(Number(options.sinceMs)))
    }
    const sql =
      'SELECT * FROM token_usage_logs' +
      (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY created_at DESC, id DESC LIMIT ?'
    params.push(limit)
    return queryAll(mainDb, sql, params).map(mapUsageRow)
  }

  async function getCachedBriefing(targetPath) {
    await ensureReady()
    const key = normalizePrismPathKey(targetPath)
    if (!key) return null
    const row = queryOne(cacheDb, 'SELECT * FROM folder_briefings WHERE path_key = ?', [key])
    return mapBriefingRow(row)
  }

  async function saveCachedBriefing(targetPath, record = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const key = normalizePrismPathKey(targetPath)
      if (!key) throw new Error('无效目录路径')
      const updatedAt = Number.isFinite(Number(record.updatedAt)) ? Math.round(Number(record.updatedAt)) : now()
      const payloadJson = JSON.stringify(record.payload || {})
      cacheDb.run(
        `INSERT INTO folder_briefings (
          path_key, fingerprint, schema_version, archetype, preset_id, channel, model, payload_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path_key) DO UPDATE SET
          fingerprint = excluded.fingerprint,
          schema_version = excluded.schema_version,
          archetype = excluded.archetype,
          preset_id = excluded.preset_id,
          channel = excluded.channel,
          model = excluded.model,
          payload_json = excluded.payload_json,
          updated_at = excluded.updated_at`,
        [
          key,
          String(record.fingerprint || ''),
          clampInt(record.schemaVersion, 1, 1, 99),
          String(record.archetype || 'general'),
          String(record.presetId || 'auto'),
          String(record.channel || 'llm.stream'),
          record.model == null ? null : String(record.model),
          payloadJson,
          updatedAt,
        ],
      )
      await atomicWriteDb(cacheDb, cacheDbPath)
      return getCachedBriefing(targetPath)
    })
  }

  async function getCachedBase(targetPath) {
    await ensureReady()
    const key = normalizePrismPathKey(targetPath)
    if (!key) return null
    const row = queryOne(cacheDb, 'SELECT * FROM folder_base_cache WHERE path_key = ?', [key])
    return mapBaseCacheRow(row)
  }

  async function saveCachedBase(targetPath, record = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const key = normalizePrismPathKey(targetPath)
      if (!key) throw new Error('无效目录路径')
      const updatedAt = Number.isFinite(Number(record.updatedAt)) ? Math.round(Number(record.updatedAt)) : now()
      const timelineAnnotationsJson = JSON.stringify(
        record.timelineAnnotations && typeof record.timelineAnnotations === 'object' ? record.timelineAnnotations : {},
      )
      const fileGroupsJson = JSON.stringify(Array.isArray(record.fileGroups) ? record.fileGroups : [])
      cacheDb.run(
        `INSERT INTO folder_base_cache (
          path_key, fingerprint, selection_hash, timeline_annotations_json, file_groups_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(path_key) DO UPDATE SET
          fingerprint = excluded.fingerprint,
          selection_hash = excluded.selection_hash,
          timeline_annotations_json = excluded.timeline_annotations_json,
          file_groups_json = excluded.file_groups_json,
          updated_at = excluded.updated_at`,
        [
          key,
          String(record.fingerprint || ''),
          String(record.selectionHash || ''),
          timelineAnnotationsJson,
          fileGroupsJson,
          updatedAt,
        ],
      )
      await atomicWriteDb(cacheDb, cacheDbPath)
      return getCachedBase(targetPath)
    })
  }

  async function getCachedSemantic(targetPath, presetKey = 'auto') {
    await ensureReady()
    const key = normalizePrismPathKey(targetPath)
    const pKey = String(presetKey || 'auto').trim() || 'auto'
    if (!key) return null
    const row = queryOne(cacheDb, 'SELECT * FROM folder_semantic_cache WHERE path_key = ? AND preset_key = ?', [
      key,
      pKey,
    ])
    return mapSemanticCacheRow(row)
  }

  async function saveCachedSemantic(targetPath, record = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const key = normalizePrismPathKey(targetPath)
      if (!key) throw new Error('无效目录路径')
      const presetKey = String(record.presetKey || record.presetId || 'auto').trim() || 'auto'
      const updatedAt = Number.isFinite(Number(record.updatedAt)) ? Math.round(Number(record.updatedAt)) : now()
      const sectionsJson = JSON.stringify(Array.isArray(record.sections) ? record.sections : [])
      cacheDb.run(
        `INSERT INTO folder_semantic_cache (
          path_key, preset_key, fingerprint, selection_hash, schema_version,
          archetype, preset_id, channel, model, headline, stage_label, sections_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path_key, preset_key) DO UPDATE SET
          fingerprint = excluded.fingerprint,
          selection_hash = excluded.selection_hash,
          schema_version = excluded.schema_version,
          archetype = excluded.archetype,
          preset_id = excluded.preset_id,
          channel = excluded.channel,
          model = excluded.model,
          headline = excluded.headline,
          stage_label = excluded.stage_label,
          sections_json = excluded.sections_json,
          updated_at = excluded.updated_at`,
        [
          key,
          presetKey,
          String(record.fingerprint || ''),
          String(record.selectionHash || ''),
          clampInt(record.schemaVersion, 1, 1, 99),
          String(record.archetype || 'general'),
          String(record.presetId || 'auto'),
          String(record.channel || 'llm.stream'),
          record.model == null ? null : String(record.model),
          String(record.headline || ''),
          String(record.stageLabel || ''),
          sectionsJson,
          updatedAt,
        ],
      )
      await atomicWriteDb(cacheDb, cacheDbPath)
      return getCachedSemantic(targetPath, presetKey)
    })
  }

  async function deleteCachedBriefing(targetPath) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const key = normalizePrismPathKey(targetPath)
      if (!key) return false
      cacheDb.run('DELETE FROM folder_briefings WHERE path_key = ?', [key])
      cacheDb.run('DELETE FROM folder_base_cache WHERE path_key = ?', [key])
      cacheDb.run('DELETE FROM folder_semantic_cache WHERE path_key = ?', [key])
      await atomicWriteDb(cacheDb, cacheDbPath)
      return true
    })
  }

  function remapKey(key, fromKey, fromPrefix, toKey, toPrefix) {
    if (key === fromKey) return toKey
    if (key.startsWith(fromPrefix)) return toPrefix + key.slice(fromPrefix.length)
    return null
  }

  function remapRawPath(oldRaw, newKey, fromKey, toRaw) {
    if (!newKey) return oldRaw
    if (normalizePrismPathKey(oldRaw) === fromKey) return toRaw
    const toKey = normalizePrismPathKey(toRaw)
    const toPrefix = toKey.endsWith('/') ? toKey : toKey + '/'
    if (newKey.startsWith(toPrefix)) {
      const rel = newKey.slice(toPrefix.length)
      return path.join(toRaw, ...rel.split('/'))
    }
    return toRaw
  }

  async function relocatePaths(moves = []) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const list = Array.isArray(moves) ? moves : []
      let updated = 0
      let mainDirty = false
      let cacheDirty = false

      for (const move of list) {
        if (!move || !move.from || !move.to) continue
        const fromKey = normalizePrismPathKey(move.from)
        const toKey = normalizePrismPathKey(move.to)
        if (!fromKey || !toKey || fromKey === toKey) continue
        const fromPrefix = fromKey.endsWith('/') ? fromKey : fromKey + '/'
        const toPrefix = toKey.endsWith('/') ? toKey : toKey + '/'
        const toRawBase = path.resolve(String(move.to))

        const configRows = queryAll(mainDb, 'SELECT path_key, raw_path FROM folder_configs')
        for (const row of configRows) {
          const oldKey = String(row.path_key || '')
          const newKey = remapKey(oldKey, fromKey, fromPrefix, toKey, toPrefix)
          if (!newKey) continue
          const newRaw = remapRawPath(row.raw_path, newKey, fromKey, toRawBase)
          mainDb.run('DELETE FROM folder_configs WHERE path_key = ?', [newKey])
          mainDb.run('UPDATE folder_configs SET path_key = ?, raw_path = ? WHERE path_key = ?', [
            newKey,
            newRaw,
            oldKey,
          ])
          updated += 1
          mainDirty = true
        }

        const usageRows = queryAll(mainDb, 'SELECT id, path_key, raw_path FROM token_usage_logs')
        for (const row of usageRows) {
          const oldKey = String(row.path_key || '')
          const newKey = remapKey(oldKey, fromKey, fromPrefix, toKey, toPrefix)
          if (!newKey) continue
          const newRaw = remapRawPath(row.raw_path, newKey, fromKey, toRawBase)
          mainDb.run('UPDATE token_usage_logs SET path_key = ?, raw_path = ? WHERE id = ?', [newKey, newRaw, row.id])
          updated += 1
          mainDirty = true
        }

        const historyRows = queryAll(mainDb, 'SELECT path_key, raw_path FROM prism_history')
        for (const row of historyRows) {
          const oldKey = String(row.path_key || '')
          const newKey = remapKey(oldKey, fromKey, fromPrefix, toKey, toPrefix)
          if (!newKey) continue
          const newRaw = remapRawPath(row.raw_path, newKey, fromKey, toRawBase)
          mainDb.run('DELETE FROM prism_history WHERE path_key = ?', [newKey])
          mainDb.run('UPDATE prism_history SET path_key = ?, raw_path = ? WHERE path_key = ?', [newKey, newRaw, oldKey])
          updated += 1
          mainDirty = true
        }

        const gazetteEdRows = queryAll(mainDb, 'SELECT path_key, raw_path FROM gazette_editorial_configs')
        for (const row of gazetteEdRows) {
          const oldKey = String(row.path_key || '')
          const newKey = remapKey(oldKey, fromKey, fromPrefix, toKey, toPrefix)
          if (!newKey) continue
          const newRaw = remapRawPath(row.raw_path, newKey, fromKey, toRawBase)
          mainDb.run('DELETE FROM gazette_editorial_configs WHERE path_key = ?', [newKey])
          mainDb.run('UPDATE gazette_editorial_configs SET path_key = ?, raw_path = ? WHERE path_key = ?', [
            newKey,
            newRaw,
            oldKey,
          ])
          updated += 1
          mainDirty = true
        }

        const gazetteIssueRows = queryAll(mainDb, 'SELECT id, path_key, raw_path FROM gazette_issues')
        for (const row of gazetteIssueRows) {
          const oldKey = String(row.path_key || '')
          const newKey = remapKey(oldKey, fromKey, fromPrefix, toKey, toPrefix)
          if (!newKey) continue
          const newRaw = remapRawPath(row.raw_path, newKey, fromKey, toRawBase)
          mainDb.run('UPDATE gazette_issues SET path_key = ?, raw_path = ? WHERE id = ?', [newKey, newRaw, row.id])
          updated += 1
          mainDirty = true
        }

        const gazetteSrcKeys = queryAll(mainDb, 'SELECT DISTINCT path_key FROM gazette_reported_sources')
        for (const row of gazetteSrcKeys) {
          const oldKey = String(row.path_key || '')
          const newKey = remapKey(oldKey, fromKey, fromPrefix, toKey, toPrefix)
          if (!newKey) continue
          mainDb.run('DELETE FROM gazette_reported_sources WHERE path_key = ?', [newKey])
          mainDb.run('UPDATE gazette_reported_sources SET path_key = ? WHERE path_key = ?', [newKey, oldKey])
          updated += 1
          mainDirty = true
        }

        const briefingRows = queryAll(cacheDb, 'SELECT path_key FROM folder_briefings')
        for (const row of briefingRows) {
          const oldKey = String(row.path_key || '')
          const newKey = remapKey(oldKey, fromKey, fromPrefix, toKey, toPrefix)
          if (!newKey) continue
          cacheDb.run('DELETE FROM folder_briefings WHERE path_key = ?', [newKey])
          cacheDb.run('UPDATE folder_briefings SET path_key = ? WHERE path_key = ?', [newKey, oldKey])
          updated += 1
          cacheDirty = true
        }

        const baseRows = queryAll(cacheDb, 'SELECT path_key FROM folder_base_cache')
        for (const row of baseRows) {
          const oldKey = String(row.path_key || '')
          const newKey = remapKey(oldKey, fromKey, fromPrefix, toKey, toPrefix)
          if (!newKey) continue
          cacheDb.run('DELETE FROM folder_base_cache WHERE path_key = ?', [newKey])
          cacheDb.run('UPDATE folder_base_cache SET path_key = ? WHERE path_key = ?', [newKey, oldKey])
          updated += 1
          cacheDirty = true
        }

        const semanticRows = queryAll(cacheDb, 'SELECT DISTINCT path_key FROM folder_semantic_cache')
        for (const row of semanticRows) {
          const oldKey = String(row.path_key || '')
          const newKey = remapKey(oldKey, fromKey, fromPrefix, toKey, toPrefix)
          if (!newKey) continue
          cacheDb.run('DELETE FROM folder_semantic_cache WHERE path_key = ?', [newKey])
          cacheDb.run('UPDATE folder_semantic_cache SET path_key = ? WHERE path_key = ?', [newKey, oldKey])
          updated += 1
          cacheDirty = true
        }
      }

      if (mainDirty) await atomicWriteDb(mainDb, mainDbPath)
      if (cacheDirty) await atomicWriteDb(cacheDb, cacheDbPath)
      return { ok: true, updated }
    })
  }

  async function getDiagnosticsInfo() {
    try {
      await ensureReady()
      const countOf = (db, table) => {
        const row = db ? queryOne(db, `SELECT COUNT(*) AS cnt FROM ${table}`) : null
        return row && Number.isFinite(Number(row.cnt)) ? Number(row.cnt) : 0
      }
      return {
        ok: true,
        mainDbPath,
        cacheDbPath,
        folderConfigsCount: countOf(mainDb, 'folder_configs'),
        presetsCount: countOf(mainDb, 'semantic_presets'),
        usageLogsCount: countOf(mainDb, 'token_usage_logs'),
        historyCount: countOf(mainDb, 'prism_history'),
        gazetteIssuesCount: countOf(mainDb, 'gazette_issues'),
        gazetteReportedSourcesCount: countOf(mainDb, 'gazette_reported_sources'),
        cachedBriefingsCount: countOf(cacheDb, 'folder_briefings'),
        baseCacheCount: countOf(cacheDb, 'folder_base_cache'),
        semanticCacheCount: countOf(cacheDb, 'folder_semantic_cache'),
      }
    } catch (error) {
      return {
        ok: false,
        error: String((error && error.message) || error),
        mainDbPath,
        cacheDbPath,
      }
    }
  }

  async function close() {
    closed = true
    if (initPromise) {
      await initPromise.catch(() => {})
    }
    await writeChain.catch(() => {})
    if (mainDb) {
      try {
        mainDb.close()
      } catch {
        /* ignore */
      }
      mainDb = null
    }
    if (cacheDb) {
      try {
        cacheDb.close()
      } catch {
        /* ignore */
      }
      cacheDb = null
    }
  }

  return {
    getFolderConfig,
    saveFolderConfig,
    getGlobalSettings,
    saveGlobalSettings,
    listPrismHistory,
    recordPrismHistory,
    removePrismHistory,
    clearPrismHistory,
    listAutoEnterPathKeys,
    listAutoEnterDisabledPathKeys,
    listConfiguredPathKeys,
    listAppliedLensesByPathKey,
    resetLensState,
    resetFolderState,
    getGazetteEditorialConfig,
    saveGazetteEditorialConfig,
    saveGazetteIssue,
    listGazetteIssues,
    getGazetteIssue,
    listGazetteReportedSources,
    listPresets,
    savePreset,
    deletePreset,
    appendTokenUsage,
    listTokenUsage,
    getCachedBriefing,
    saveCachedBriefing,
    getCachedBase,
    saveCachedBase,
    getCachedSemantic,
    saveCachedSemantic,
    deleteCachedBriefing,
    relocatePaths,
    getDiagnosticsInfo,
    close,
  }
}

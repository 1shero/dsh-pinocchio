/**
 * Host-side independent WASM SQLite (`sql.js`) store for Notification Center:
 * `<dataDir>/notifications/notifications.db`.
 *
 * Persists:
 * 1. `notification_settings` — popup & source-archiving toggles;
 * 2. `ai_reply_notifications` — structured summaries (<= 3 sentences) for
 *    unopened user AI sessions, deleted automatically when read/dismissed;
 * 3. `ai_interaction_history` — resolved AI permission approval & question
 *    records (migrated cleanly from legacy localStorage).
 *
 * Zero native C++ `.node` dependencies, lazy init, atomic temp+rename writes,
 * and Fail-Closed corrupt DB rebuild. No module-level mutable state.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { loadSqlJs, resolveSqlWasmDir } from './vendor-resolve.js'

export const DEFAULT_NOTIFICATION_SETTINGS = Object.freeze({
  replyPopupEnabled: true,
  replySummaryEnabled: true,
  storeAiReplies: true,
  storeAiInteractions: true,
  storeToasterNotifications: true,
})

const MAX_STORED_REPLIES = 200
const MAX_STORED_INTERACTIONS = 200

export function sanitizeNotificationSettings(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  return {
    replyPopupEnabled: src.replyPopupEnabled !== false,
    replySummaryEnabled: src.replySummaryEnabled !== false,
    storeAiReplies: src.storeAiReplies !== false,
    storeAiInteractions: src.storeAiInteractions !== false,
    storeToasterNotifications: src.storeToasterNotifications !== false,
  }
}

export function normalizeNotificationWorkspaceKey(workspaceId, workspacePath, workspaceTitle) {
  if (workspacePath) {
    return String(workspacePath).trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  }
  if (workspaceId) return 'ws:' + String(workspaceId)
  if (workspaceTitle) return 'title:' + String(workspaceTitle)
  return 'unknown'
}

function safeJsonParse(text, fallback) {
  if (typeof text !== 'string' || !text.trim()) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

function queryAll(db, sql, params = []) {
  const stmt = db.prepare(sql)
  try {
    if (params.length > 0) stmt.bind(params)
    const rows = []
    while (stmt.step()) rows.push(stmt.getAsObject())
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
    CREATE TABLE IF NOT EXISTS notification_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_reply_notifications (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      workspace_id TEXT,
      workspace_path TEXT NOT NULL DEFAULT '',
      workspace_title TEXT NOT NULL DEFAULT '',
      workspace_key TEXT NOT NULL DEFAULT '',
      session_title TEXT NOT NULL DEFAULT '',
      seq INTEGER,
      reply_hash TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'llm',
      headline TEXT NOT NULL DEFAULT '',
      details_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'done',
      raw_preview TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_reply_session
      ON ai_reply_notifications(session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ai_reply_created
      ON ai_reply_notifications(created_at DESC);
    CREATE TABLE IF NOT EXISTS ai_interaction_history (
      id TEXT PRIMARY KEY,
      pending_key TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'question',
      title TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      decision TEXT NOT NULL DEFAULT 'resolved',
      decision_summary TEXT NOT NULL DEFAULT '已处理',
      session_id TEXT NOT NULL DEFAULT '',
      session_title TEXT NOT NULL DEFAULT '',
      workspace_id TEXT,
      workspace_title TEXT NOT NULL DEFAULT '',
      workspace_path TEXT NOT NULL DEFAULT '',
      workspace_key TEXT NOT NULL DEFAULT '',
      is_subagent INTEGER NOT NULL DEFAULT 0,
      parent_session_id TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_hist_resolved
      ON ai_interaction_history(resolved_at DESC);
  `)
}

function rowToReply(row) {
  if (!row || !row.id) return null
  const details = safeJsonParse(row.details_json, [])
  return {
    id: String(row.id),
    sessionId: String(row.session_id || ''),
    workspaceId: row.workspace_id ? String(row.workspace_id) : null,
    workspacePath: String(row.workspace_path || ''),
    workspaceTitle: String(row.workspace_title || '未知工作区'),
    workspaceKey: String(
      row.workspace_key || normalizeNotificationWorkspaceKey(row.workspace_id, row.workspace_path, row.workspace_title),
    ),
    sessionTitle: String(row.session_title || row.session_id || ''),
    seq: row.seq === null || row.seq === undefined ? null : Number(row.seq),
    replyHash: String(row.reply_hash || ''),
    mode: String(row.mode || 'llm'),
    headline: String(row.headline || ''),
    details: Array.isArray(details)
      ? details
          .map((d) => String(d || ''))
          .filter(Boolean)
          .slice(0, 2)
      : [],
    status: String(row.status || 'done'),
    rawPreview: String(row.raw_preview || ''),
    createdAt: Number(row.created_at) || 0,
  }
}

function rowToInteraction(row) {
  if (!row || !row.id) return null
  return {
    id: String(row.id),
    pendingKey: String(row.pending_key || ''),
    kind: String(row.kind || 'question'),
    title: String(row.title || 'AI 交互'),
    detail: String(row.detail || ''),
    decision: String(row.decision || 'resolved'),
    decisionSummary: String(row.decision_summary || '已处理'),
    sessionId: String(row.session_id || ''),
    sessionTitle: String(row.session_title || row.session_id || ''),
    workspaceId: row.workspace_id ? String(row.workspace_id) : null,
    workspaceTitle: String(row.workspace_title || '未知工作区'),
    workspacePath: String(row.workspace_path || ''),
    workspaceKey: String(
      row.workspace_key || normalizeNotificationWorkspaceKey(row.workspace_id, row.workspace_path, row.workspace_title),
    ),
    isSubagent: Boolean(row.is_subagent),
    parentSessionId: row.parent_session_id ? String(row.parent_session_id) : null,
    createdAt: Number(row.created_at) || 0,
    resolvedAt: Number(row.resolved_at) || Number(row.created_at) || 0,
  }
}

export function createNotificationStore(deps = {}) {
  const dataDir = String(deps.dataDir || '').trim()
  if (!dataDir) throw new Error('createNotificationStore: dataDir 不能为空')
  const loadSqlModule = typeof deps.sqlLoader === 'function' ? deps.sqlLoader : loadSqlJs
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}

  const dbDir = path.join(dataDir, 'notifications')
  const dbPath = path.join(dbDir, 'notifications.db')

  let sqlEngine = null
  let db = null
  let initPromise = null
  let writeChain = Promise.resolve()
  let cachedSettings = Object.assign({}, DEFAULT_NOTIFICATION_SETTINGS)
  let settingsLoaded = false
  let disposed = false

  async function ensureEngine() {
    if (sqlEngine) return sqlEngine
    const initSqlJs = await loadSqlModule()
    if (typeof initSqlJs !== 'function') {
      throw new Error('sql.js 加载失败')
    }
    const wasmDir = resolveSqlWasmDir()
    sqlEngine = await initSqlJs(wasmDir ? { locateFile: (file) => path.join(wasmDir, file) } : undefined)
    return sqlEngine
  }

  async function persistDb(instance) {
    if (disposed || !instance) return
    await fsp.mkdir(dbDir, { recursive: true })
    const bytes = instance.export()
    const tmp = `${dbPath}.${process.pid}.${now()}.tmp`
    await fsp.writeFile(tmp, Buffer.from(bytes))
    try {
      await fsp.rename(tmp, dbPath)
    } catch {
      await fsp.copyFile(tmp, dbPath)
      await fsp.unlink(tmp).catch(() => {})
    }
  }

  async function openDb() {
    if (db) return db
    if (initPromise) return initPromise
    initPromise = (async () => {
      const SQL = await ensureEngine()
      await fsp.mkdir(dbDir, { recursive: true })
      let fileBytes = null
      try {
        fileBytes = await fsp.readFile(dbPath)
      } catch {
        fileBytes = null
      }
      let instance = null
      if (fileBytes && fileBytes.length > 0) {
        try {
          instance = new SQL.Database(new Uint8Array(fileBytes))
          initSchema(instance)
        } catch (err) {
          onLog({
            event: 'notif-db-corrupt-rebuild',
            message: String((err && err.message) || err || 'corrupt'),
          })
          const backupPath = `${dbPath}.corrupt.${now()}`
          await fsp.rename(dbPath, backupPath).catch(() => {})
          instance = new SQL.Database()
          initSchema(instance)
          await persistDb(instance)
        }
      } else {
        instance = new SQL.Database()
        initSchema(instance)
      }
      db = instance
      return db
    })().finally(() => {
      initPromise = null
    })
    return initPromise
  }

  function enqueueWrite(task) {
    const run = writeChain.then(async () => {
      if (disposed) return null
      const instance = await openDb()
      const res = await task(instance)
      await persistDb(instance)
      return res
    })
    writeChain = run.catch(() => {})
    return run
  }

  async function getSettings() {
    const instance = await openDb()
    const row = queryOne(instance, 'SELECT value_json FROM notification_settings WHERE key = ?', ['global'])
    const parsed = row ? safeJsonParse(row.value_json, {}) : {}
    cachedSettings = sanitizeNotificationSettings(parsed)
    settingsLoaded = true
    return Object.assign({}, cachedSettings)
  }

  function getCachedSettingsSync() {
    return Object.assign({}, cachedSettings)
  }

  async function saveSettings(patchObj) {
    const current = settingsLoaded ? cachedSettings : await getSettings()
    const merged = sanitizeNotificationSettings(Object.assign({}, current, patchObj || {}))
    const ts = now()
    await enqueueWrite((instance) => {
      instance.run('INSERT OR REPLACE INTO notification_settings (key, value_json, updated_at) VALUES (?, ?, ?)', [
        'global',
        JSON.stringify(merged),
        ts,
      ])
    })
    cachedSettings = merged
    settingsLoaded = true
    return Object.assign({}, merged)
  }

  async function listAiReplies({ limit = MAX_STORED_REPLIES } = {}) {
    const instance = await openDb()
    const cap = Math.max(1, Math.min(MAX_STORED_REPLIES, Number(limit) || MAX_STORED_REPLIES))
    const rows = queryAll(instance, 'SELECT * FROM ai_reply_notifications ORDER BY created_at DESC LIMIT ?', [cap])
    return rows.map(rowToReply).filter(Boolean)
  }

  async function saveAiReply(record) {
    if (!record || typeof record !== 'object' || !record.sessionId) return null
    const ts = Number(record.createdAt) || now()
    const id = String(record.id || `air-${ts.toString(36)}-${Math.random().toString(36).slice(2, 7)}`)
    const sessionId = String(record.sessionId)
    const workspaceId = record.workspaceId ? String(record.workspaceId) : null
    const workspacePath = String(record.workspacePath || '')
    const workspaceTitle = String(record.workspaceTitle || '未知工作区')
    const workspaceKey = String(
      record.workspaceKey || normalizeNotificationWorkspaceKey(workspaceId, workspacePath, workspaceTitle),
    )
    const sessionTitle = String(record.sessionTitle || sessionId)
    const seq = record.seq === null || record.seq === undefined ? null : Number(record.seq)
    const replyHash = String(record.replyHash || '')
    const mode = String(record.mode || 'llm')
    const headline = String(record.headline || '').trim()
    const details = Array.isArray(record.details)
      ? record.details
          .map((d) => String(d || '').trim())
          .filter(Boolean)
          .slice(0, 2)
      : []
    const status = String(record.status || 'done')
    const rawPreview = String(record.rawPreview || '').trim()

    await enqueueWrite((instance) => {
      // Keep the newest unread summary per session so multiple turns while away
      // never clutter the Notification Center with stale duplicates for the same session.
      instance.run('DELETE FROM ai_reply_notifications WHERE session_id = ?', [sessionId])
      instance.run(
        `INSERT OR REPLACE INTO ai_reply_notifications (
          id, session_id, workspace_id, workspace_path, workspace_title, workspace_key,
          session_title, seq, reply_hash, mode, headline, details_json, status, raw_preview, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          sessionId,
          workspaceId,
          workspacePath,
          workspaceTitle,
          workspaceKey,
          sessionTitle,
          seq,
          replyHash,
          mode,
          headline,
          JSON.stringify(details),
          status,
          rawPreview,
          ts,
        ],
      )
      instance.run(
        `DELETE FROM ai_reply_notifications WHERE id NOT IN (
          SELECT id FROM ai_reply_notifications ORDER BY created_at DESC LIMIT ?
        )`,
        [MAX_STORED_REPLIES],
      )
    })

    return {
      id,
      sessionId,
      workspaceId,
      workspacePath,
      workspaceTitle,
      workspaceKey,
      sessionTitle,
      seq,
      replyHash,
      mode,
      headline,
      details,
      status,
      rawPreview,
      createdAt: ts,
    }
  }

  async function dismissAiReplies({ id, sessionId, sessionIds, workspaceKey, all } = {}) {
    let removed = 0
    await enqueueWrite((instance) => {
      if (all === true) {
        const before = queryOne(instance, 'SELECT COUNT(*) AS c FROM ai_reply_notifications')
        instance.run('DELETE FROM ai_reply_notifications')
        removed = Number(before && before.c) || 0
        return
      }
      if (id) {
        const before = queryOne(instance, 'SELECT COUNT(*) AS c FROM ai_reply_notifications WHERE id = ?', [String(id)])
        instance.run('DELETE FROM ai_reply_notifications WHERE id = ?', [String(id)])
        removed = Number(before && before.c) || 0
        return
      }
      if (Array.isArray(sessionIds) && sessionIds.length > 0) {
        for (const sid of sessionIds) {
          if (!sid) continue
          const before = queryOne(instance, 'SELECT COUNT(*) AS c FROM ai_reply_notifications WHERE session_id = ?', [
            String(sid),
          ])
          instance.run('DELETE FROM ai_reply_notifications WHERE session_id = ?', [String(sid)])
          removed += Number(before && before.c) || 0
        }
        return
      }
      if (sessionId) {
        const before = queryOne(instance, 'SELECT COUNT(*) AS c FROM ai_reply_notifications WHERE session_id = ?', [
          String(sessionId),
        ])
        instance.run('DELETE FROM ai_reply_notifications WHERE session_id = ?', [String(sessionId)])
        removed = Number(before && before.c) || 0
        return
      }
      if (workspaceKey) {
        const before = queryOne(instance, 'SELECT COUNT(*) AS c FROM ai_reply_notifications WHERE workspace_key = ?', [
          String(workspaceKey),
        ])
        instance.run('DELETE FROM ai_reply_notifications WHERE workspace_key = ?', [String(workspaceKey)])
        removed = Number(before && before.c) || 0
      }
    })
    return { removed }
  }

  async function listAiInteractions({ limit = MAX_STORED_INTERACTIONS } = {}) {
    const instance = await openDb()
    const cap = Math.max(1, Math.min(MAX_STORED_INTERACTIONS, Number(limit) || MAX_STORED_INTERACTIONS))
    const rows = queryAll(instance, 'SELECT * FROM ai_interaction_history ORDER BY resolved_at DESC LIMIT ?', [cap])
    return rows.map(rowToInteraction).filter(Boolean)
  }

  async function saveAiInteractions(input) {
    const items = (Array.isArray(input) ? input : input ? [input] : []).filter((item) => item && item.id)
    if (items.length === 0) return { saved: 0 }
    await enqueueWrite((instance) => {
      const stmt = instance.prepare(
        `INSERT OR IGNORE INTO ai_interaction_history (
          id, pending_key, kind, title, detail, decision, decision_summary,
          session_id, session_title, workspace_id, workspace_title, workspace_path,
          workspace_key, is_subagent, parent_session_id, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      try {
        for (const raw of items) {
          const workspaceId = raw.workspaceId ? String(raw.workspaceId) : null
          const workspacePath = String(raw.workspacePath || '')
          const workspaceTitle = String(raw.workspaceTitle || '未知工作区')
          const workspaceKey = String(
            raw.workspaceKey || normalizeNotificationWorkspaceKey(workspaceId, workspacePath, workspaceTitle),
          )
          const createdAt = Number(raw.createdAt) || now()
          const resolvedAt = Number(raw.resolvedAt) || createdAt
          stmt.run([
            String(raw.id),
            String(raw.pendingKey || ''),
            String(raw.kind || 'question'),
            String(raw.title || 'AI 交互'),
            String(raw.detail || ''),
            String(raw.decision || 'resolved'),
            String(raw.decisionSummary || '已处理'),
            String(raw.sessionId || ''),
            String(raw.sessionTitle || raw.sessionId || ''),
            workspaceId,
            workspaceTitle,
            workspacePath,
            workspaceKey,
            raw.isSubagent ? 1 : 0,
            raw.parentSessionId ? String(raw.parentSessionId) : null,
            createdAt,
            resolvedAt,
          ])
        }
      } finally {
        stmt.free()
      }
      instance.run(
        `DELETE FROM ai_interaction_history WHERE id NOT IN (
          SELECT id FROM ai_interaction_history ORDER BY resolved_at DESC LIMIT ?
        )`,
        [MAX_STORED_INTERACTIONS],
      )
    })
    return { saved: items.length }
  }

  async function deleteAiInteractions({ id, workspaceKey, all } = {}) {
    await enqueueWrite((instance) => {
      if (all === true) {
        instance.run('DELETE FROM ai_interaction_history')
        return
      }
      if (id) {
        instance.run('DELETE FROM ai_interaction_history WHERE id = ?', [String(id)])
        return
      }
      if (workspaceKey) {
        instance.run('DELETE FROM ai_interaction_history WHERE workspace_key = ?', [String(workspaceKey)])
      }
    })
    return { ok: true }
  }

  async function getSnapshot() {
    const [settings, aiReplies, aiHistory] = await Promise.all([getSettings(), listAiReplies(), listAiInteractions()])
    return { ok: true, settings, aiReplies, aiHistory }
  }

  function dispose() {
    disposed = true
    if (db) {
      try {
        db.close()
      } catch {
        /* ignore */
      }
      db = null
    }
  }

  return {
    dbPath,
    getSettings,
    getCachedSettingsSync,
    saveSettings,
    listAiReplies,
    saveAiReply,
    dismissAiReplies,
    listAiInteractions,
    saveAiInteractions,
    deleteAiInteractions,
    getSnapshot,
    dispose,
  }
}

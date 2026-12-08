/**
 * Host-side persistent WASM SQLite (`sql.js`) store for Mainline B1
 * Upstream Evidence Board（「溯流 · 证据墙」）.
 *
 * - Persistent storage at `<dataDir>/upstream/upstream.db` (never inside `cache/`)
 * - Lazy `sql.js` WASM initialization (never loaded when component is disabled or unused)
 * - Atomic temp-file + rename persistence and Fail-Closed corrupt DB backup & rebuild
 * - Lightweight synchronous sidecar `<dataDir>/upstream/hidden-sessions.json` so
 *   `isHiddenSession()` / `getHiddenSessionIds()` work at Host boot before WASM loads
 *
 * Zero module-level mutable state.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { loadSqlJs, resolveSqlWasmDir } from './vendor-resolve.js'

const VALID_NODE_KINDS = Object.freeze(['origin', 'local', 'concept', 'assumption', 'context', 'audit'])
const VALID_EDGE_RELATIONS = Object.freeze(['define', 'prove', 'context', 'conflict'])
const VALID_VIEW_MODES = Object.freeze(['board', 'focus'])

function normalizePathKey(value) {
  const raw = String(value == null ? '' : value)
    .trim()
    .replace(/^\\\\\?\\/, '')
  if (!raw) return ''
  let normalized = raw.replace(/\\/g, '/').replace(/\/+/g, '/')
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

function nullableReal(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  if (!Number.isFinite(num)) return null
  return num
}

function safeJsonParse(text, fallback) {
  if (typeof text !== 'string' || !text.trim()) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

function sanitizeExtraFiles(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const raw = String(item == null ? '' : item).trim()
    if (!raw) continue
    const key = normalizePathKey(raw)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(raw)
    if (out.length >= 24) break
  }
  return out
}

function sanitizeViewport(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const x = Number.isFinite(Number(src.x)) ? Number(src.x) : 0
  const y = Number.isFinite(Number(src.y)) ? Number(src.y) : 0
  const z = Number.isFinite(Number(src.zoom)) ? Math.max(0.5, Math.min(1.6, Number(src.zoom))) : 1
  return { x, y, zoom: z }
}

function sanitizeNodeKind(raw) {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
  return VALID_NODE_KINDS.includes(clean) ? clean : 'concept'
}

function sanitizeEdgeRelation(raw) {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
  return VALID_EDGE_RELATIONS.includes(clean) ? clean : 'context'
}

function sanitizeViewMode(raw) {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
  return VALID_VIEW_MODES.includes(clean) ? clean : 'board'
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
    CREATE TABLE IF NOT EXISTS upstream_boards (
      board_id          TEXT PRIMARY KEY,
      title             TEXT NOT NULL,
      workspace_root    TEXT NOT NULL DEFAULT '',
      origin_file_path  TEXT NOT NULL DEFAULT '',
      origin_file_name  TEXT NOT NULL DEFAULT '',
      origin_line_start INTEGER,
      origin_line_end   INTEGER,
      origin_surface    TEXT NOT NULL DEFAULT 'preview',
      origin_selection  TEXT NOT NULL DEFAULT '',
      origin_prompt     TEXT NOT NULL DEFAULT '',
      origin_node_id    TEXT NOT NULL DEFAULT '',
      synthesis_text    TEXT NOT NULL DEFAULT '',
      extra_files_json  TEXT NOT NULL DEFAULT '[]',
      audit_enabled     INTEGER NOT NULL DEFAULT 0,
      model_spec        TEXT NOT NULL DEFAULT '',
      agent_session_id  TEXT NOT NULL DEFAULT '',
      agent_archived    INTEGER NOT NULL DEFAULT 1,
      view_mode         TEXT NOT NULL DEFAULT 'board',
      viewport_json     TEXT NOT NULL DEFAULT '{"x":0,"y":0,"zoom":1}',
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_upstream_boards_updated
      ON upstream_boards (updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_upstream_boards_file
      ON upstream_boards (origin_file_path, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_upstream_boards_session
      ON upstream_boards (agent_session_id);

    CREATE TABLE IF NOT EXISTS upstream_nodes (
      board_id          TEXT NOT NULL,
      node_id           TEXT NOT NULL,
      label             TEXT NOT NULL,
      kind              TEXT NOT NULL,
      brief_35          TEXT NOT NULL DEFAULT '',
      summary_150       TEXT NOT NULL DEFAULT '',
      source_path       TEXT NOT NULL DEFAULT '',
      source_line_start INTEGER,
      source_line_end   INTEGER,
      source_quote      TEXT NOT NULL DEFAULT '',
      source_verified   INTEGER NOT NULL DEFAULT 0,
      depth             INTEGER NOT NULL DEFAULT 0,
      understood        INTEGER NOT NULL DEFAULT 0,
      expanded          INTEGER NOT NULL DEFAULT 0,
      collapsed_branch  INTEGER NOT NULL DEFAULT 0,
      pos_x             REAL,
      pos_y             REAL,
      pos_manual        INTEGER NOT NULL DEFAULT 0,
      created_at        INTEGER NOT NULL,
      PRIMARY KEY (board_id, node_id)
    );

    CREATE TABLE IF NOT EXISTS upstream_edges (
      board_id      TEXT NOT NULL,
      edge_id       TEXT NOT NULL,
      from_node_id  TEXT NOT NULL,
      to_node_id    TEXT NOT NULL,
      relation      TEXT NOT NULL,
      label         TEXT NOT NULL DEFAULT '',
      is_audit      INTEGER NOT NULL DEFAULT 0,
      created_at    INTEGER NOT NULL,
      PRIMARY KEY (board_id, edge_id)
    );
  `)
}

function mapBoardRow(row) {
  if (!row) return null
  return {
    boardId: String(row.board_id || ''),
    title: String(row.title || ''),
    workspaceRoot: String(row.workspace_root || ''),
    originFilePath: String(row.origin_file_path || ''),
    originFileName: String(row.origin_file_name || ''),
    originLineStart: nullableInt(row.origin_line_start),
    originLineEnd: nullableInt(row.origin_line_end),
    originSurface: String(row.origin_surface || 'preview'),
    originSelection: String(row.origin_selection || ''),
    originPrompt: String(row.origin_prompt || ''),
    originNodeId: String(row.origin_node_id || ''),
    synthesisText: String(row.synthesis_text || ''),
    extraFiles: sanitizeExtraFiles(safeJsonParse(row.extra_files_json, [])),
    auditEnabled: Number(row.audit_enabled) === 1,
    modelSpec: String(row.model_spec || ''),
    agentSessionId: String(row.agent_session_id || ''),
    agentArchived: Number(row.agent_archived) !== 0,
    viewMode: sanitizeViewMode(row.view_mode),
    viewport: sanitizeViewport(safeJsonParse(row.viewport_json, null)),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  }
}

function mapNodeRow(row) {
  if (!row) return null
  return {
    boardId: String(row.board_id || ''),
    nodeId: String(row.node_id || ''),
    label: String(row.label || ''),
    kind: sanitizeNodeKind(row.kind),
    brief35: String(row.brief_35 || ''),
    summary150: String(row.summary_150 || ''),
    sourcePath: String(row.source_path || ''),
    sourceLineStart: nullableInt(row.source_line_start),
    sourceLineEnd: nullableInt(row.source_line_end),
    sourceQuote: String(row.source_quote || ''),
    sourceVerified: Number(row.source_verified) === 1,
    depth: Math.max(0, Number(row.depth) || 0),
    understood: Number(row.understood) === 1,
    expanded: Number(row.expanded) === 1,
    collapsedBranch: Number(row.collapsed_branch) === 1,
    posX: nullableReal(row.pos_x),
    posY: nullableReal(row.pos_y),
    posManual: Number(row.pos_manual) === 1,
    createdAt: Number(row.created_at) || 0,
  }
}

function mapEdgeRow(row) {
  if (!row) return null
  return {
    boardId: String(row.board_id || ''),
    edgeId: String(row.edge_id || ''),
    fromNodeId: String(row.from_node_id || ''),
    toNodeId: String(row.to_node_id || ''),
    relation: sanitizeEdgeRelation(row.relation),
    label: String(row.label || ''),
    isAudit: Number(row.is_audit) === 1,
    createdAt: Number(row.created_at) || 0,
  }
}

export function createUpstreamStore(deps = {}) {
  const dataDir = String(deps.dataDir || '').trim()
  if (!dataDir) throw new Error('createUpstreamStore: dataDir 不能为空')
  const loadSqlModule = typeof deps.sqlLoader === 'function' ? deps.sqlLoader : loadSqlJs
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}

  const upstreamDir = path.join(dataDir, 'upstream')
  const dbPath = path.join(upstreamDir, 'upstream.db')
  const hiddenIndexPath = path.join(upstreamDir, 'hidden-sessions.json')

  let sqlEngine = null
  let db = null
  let initPromise = null
  let closed = false
  let writeSeq = 0
  let writeChain = Promise.resolve()

  // Synchronous hidden session map (`sessionId -> boardId`), hydrated eagerly from
  // lightweight JSON sidecar so Host session filters hide upstream sessions on boot
  // without forcing sql.js WASM to initialize prematurely.
  const sessionToBoard = new Map()
  try {
    if (fs.existsSync(hiddenIndexPath)) {
      const raw = JSON.parse(fs.readFileSync(hiddenIndexPath, 'utf8'))
      const entries =
        raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {}
      for (const [sid, boardId] of Object.entries(entries)) {
        const cleanSid = String(sid || '').trim()
        if (cleanSid) sessionToBoard.set(cleanSid, String(boardId || ''))
      }
    }
  } catch {
    /* ignore missing or corrupt sidecar; DB sync will repair on open */
  }

  async function writeHiddenIndexAtomic() {
    await fsp.mkdir(upstreamDir, { recursive: true })
    const sessions = {}
    for (const [sid, bid] of sessionToBoard.entries()) {
      if (sid) sessions[sid] = bid || ''
    }
    writeSeq += 1
    const tmp = `${hiddenIndexPath}.tmp.${process.pid}.${writeSeq}`
    await fsp.writeFile(tmp, JSON.stringify({ schemaVersion: 1, sessions }, null, 2) + '\n', 'utf8')
    await fsp.rename(tmp, hiddenIndexPath)
  }

  async function atomicWriteDb(targetDb) {
    await fsp.mkdir(upstreamDir, { recursive: true })
    const bytes = Buffer.from(targetDb.export())
    writeSeq += 1
    const tempPath = `${dbPath}.tmp.${process.pid}.${writeSeq}`
    await fsp.writeFile(tempPath, bytes)
    await fsp.rename(tempPath, dbPath)
  }

  function syncHiddenMapFromDb(targetDb) {
    const rows = queryAll(
      targetDb,
      "SELECT board_id, agent_session_id FROM upstream_boards WHERE agent_session_id IS NOT NULL AND agent_session_id != ''",
    )
    const activeFromDb = new Map()
    for (const row of rows) {
      const sid = String(row.agent_session_id || '').trim()
      if (sid) activeFromDb.set(sid, String(row.board_id || ''))
    }
    for (const [sid, bid] of activeFromDb.entries()) {
      sessionToBoard.set(sid, bid)
    }
  }

  async function openDatabase(SQL) {
    await fsp.mkdir(upstreamDir, { recursive: true })
    let existing = null
    try {
      existing = await fsp.readFile(dbPath)
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }

    if (existing && existing.length > 0) {
      let opened = null
      try {
        opened = new SQL.Database(existing)
        const check = queryOne(opened, 'PRAGMA quick_check')
        const checkVal = check ? Object.values(check)[0] : ''
        if (String(checkVal).toLowerCase() !== 'ok') {
          throw new Error(`quick_check failed: ${checkVal}`)
        }
        initSchema(opened)
        syncHiddenMapFromDb(opened)
        return opened
      } catch (error) {
        if (opened) {
          try {
            opened.close()
          } catch {
            /* ignore close error */
          }
        }
        const backup = `${dbPath}.corrupt.${now()}`
        await fsp.rename(dbPath, backup).catch(() => {})
        onLog({
          event: 'upstream-db-corrupt-rebuilt',
          backup,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }

    const fresh = new SQL.Database()
    initSchema(fresh)
    await atomicWriteDb(fresh)
    return fresh
  }

  async function ensureReady() {
    if (closed) throw new Error('UpstreamStore 已关闭')
    if (db) return
    if (initPromise) return initPromise
    initPromise = (async () => {
      const initSqlJs = await loadSqlModule()
      if (typeof initSqlJs !== 'function') throw new Error('sql.js 初始化器不可用')
      const wasmDir = resolveSqlWasmDir()
      sqlEngine = await initSqlJs(wasmDir ? { locateFile: (file) => path.join(wasmDir, file) } : undefined)
      const opened = await openDatabase(sqlEngine)
      if (closed) {
        try {
          opened.close()
        } catch {
          /* ignore */
        }
        throw new Error('UpstreamStore 已关闭')
      }
      db = opened
    })()
    try {
      await initPromise
    } catch (error) {
      initPromise = null
      throw error
    }
  }

  function runInTransaction(database, fn) {
    database.run('BEGIN TRANSACTION')
    try {
      const result = fn()
      database.run('COMMIT')
      return result
    } catch (error) {
      try {
        database.run('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw error
    }
  }

  function runSerializedWrite(task) {
    const next = writeChain.then(task, task)
    writeChain = next.catch(() => {})
    return next
  }

  function registerHiddenSession(sessionId, boardId = '') {
    const sid = String(sessionId || '').trim()
    if (!sid) return
    sessionToBoard.set(sid, String(boardId || ''))
    runSerializedWrite(() => writeHiddenIndexAtomic().catch(() => {}))
  }

  function unregisterHiddenSession(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid || !sessionToBoard.has(sid)) return
    sessionToBoard.delete(sid)
    runSerializedWrite(() => writeHiddenIndexAtomic().catch(() => {}))
  }

  function isHiddenSession(sessionId) {
    const sid = String(sessionId || '').trim()
    return Boolean(sid && sessionToBoard.has(sid))
  }

  function getHiddenSessionIds() {
    return Array.from(sessionToBoard.keys())
  }

  function getHiddenSessionIdSet() {
    return new Set(sessionToBoard.keys())
  }

  function getBySessionId(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid || !sessionToBoard.has(sid)) return null
    return { boardId: sessionToBoard.get(sid) || '', agentSessionId: sid }
  }

  function readBoardFullSync(boardId) {
    const bRow = queryOne(db, 'SELECT * FROM upstream_boards WHERE board_id = ?', [boardId])
    if (!bRow) return null
    const nRows = queryAll(
      db,
      'SELECT * FROM upstream_nodes WHERE board_id = ? ORDER BY depth ASC, created_at ASC, node_id ASC',
      [boardId],
    )
    const eRows = queryAll(db, 'SELECT * FROM upstream_edges WHERE board_id = ? ORDER BY created_at ASC, edge_id ASC', [
      boardId,
    ])
    return {
      board: mapBoardRow(bRow),
      nodes: nRows.map(mapNodeRow),
      edges: eRows.map(mapEdgeRow),
    }
  }

  function insertNodeSync(boardId, node, ts) {
    const nid = String((node && node.nodeId) || (node && node.id) || `n_${crypto.randomUUID().slice(0, 8)}`).trim()
    const createdAt = Number.isFinite(Number(node && node.createdAt)) ? Math.round(Number(node.createdAt)) : ts
    db.run(
      `INSERT OR REPLACE INTO upstream_nodes (
        board_id, node_id, label, kind, brief_35, summary_150,
        source_path, source_line_start, source_line_end, source_quote, source_verified,
        depth, understood, expanded, collapsed_branch, pos_x, pos_y, pos_manual, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        boardId,
        nid,
        String((node && node.label) || '未命名节点').slice(0, 48),
        sanitizeNodeKind(node && node.kind),
        String((node && node.brief35) || '').slice(0, 80),
        String((node && node.summary150) || '').slice(0, 320),
        String((node && node.sourcePath) || ''),
        nullableInt(node && node.sourceLineStart),
        nullableInt(node && node.sourceLineEnd),
        String((node && node.sourceQuote) || '').slice(0, 240),
        node && node.sourceVerified ? 1 : 0,
        Math.max(0, Math.round(Number(node && node.depth) || 0)),
        node && node.understood ? 1 : 0,
        node && node.expanded ? 1 : 0,
        node && node.collapsedBranch ? 1 : 0,
        nullableReal(node && node.posX),
        nullableReal(node && node.posY),
        node && node.posManual ? 1 : 0,
        createdAt,
      ],
    )
  }

  function insertEdgeSync(boardId, edge, ts) {
    const eid = String((edge && edge.edgeId) || (edge && edge.id) || `e_${crypto.randomUUID().slice(0, 8)}`).trim()
    const fromId = String((edge && edge.fromNodeId) || '').trim()
    const toId = String((edge && edge.toNodeId) || '').trim()
    if (!fromId || !toId || fromId === toId) return
    const createdAt = Number.isFinite(Number(edge && edge.createdAt)) ? Math.round(Number(edge.createdAt)) : ts
    db.run(
      `INSERT OR REPLACE INTO upstream_edges (
        board_id, edge_id, from_node_id, to_node_id, relation, label, is_audit, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        boardId,
        eid,
        fromId,
        toId,
        sanitizeEdgeRelation(edge && edge.relation),
        String((edge && edge.label) || '').slice(0, 24),
        edge && edge.isAudit ? 1 : 0,
        createdAt,
      ],
    )
  }

  async function listBoards(options = {}) {
    await ensureReady()
    const limit = Math.max(1, Math.min(200, Math.round(Number(options && options.limit) || 60)))
    const rows = queryAll(
      db,
      `SELECT b.*,
        (SELECT COUNT(*) FROM upstream_nodes n WHERE n.board_id = b.board_id) AS node_count,
        (SELECT COUNT(*) FROM upstream_nodes n WHERE n.board_id = b.board_id AND n.understood = 1) AS understood_count
       FROM upstream_boards b
       ORDER BY b.updated_at DESC
       LIMIT ?`,
      [limit],
    )
    const targetKey = normalizePathKey(options && options.originFilePath)
    const items = rows.map((row) => {
      const board = mapBoardRow(row)
      const sameFile = Boolean(targetKey && normalizePathKey(board.originFilePath) === targetKey)
      return Object.assign(board, {
        nodeCount: Number(row.node_count) || 0,
        understoodCount: Number(row.understood_count) || 0,
        sameFile,
      })
    })
    if (targetKey) {
      items.sort((a, b) => {
        if (a.sameFile !== b.sameFile) return a.sameFile ? -1 : 1
        return (b.updatedAt || 0) - (a.updatedAt || 0)
      })
    }
    return items
  }

  async function getBoard(boardId) {
    const cleanId = String(boardId || '').trim()
    if (!cleanId) return null
    await ensureReady()
    return readBoardFullSync(cleanId)
  }

  async function createBoard(record = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const ts = now()
      const boardId = String(record.boardId || '').trim() || `ub_${crypto.randomUUID().slice(0, 10)}`
      const agentSessionId = String(record.agentSessionId || '').trim()
      const createdAt = Number.isFinite(Number(record.createdAt)) ? Math.round(Number(record.createdAt)) : ts
      const updatedAt = Number.isFinite(Number(record.updatedAt)) ? Math.round(Number(record.updatedAt)) : ts

      runInTransaction(db, () => {
        db.run(
          `INSERT OR REPLACE INTO upstream_boards (
          board_id, title, workspace_root, origin_file_path, origin_file_name,
          origin_line_start, origin_line_end, origin_surface, origin_selection,
          origin_prompt, origin_node_id, synthesis_text, extra_files_json,
          audit_enabled, model_spec, agent_session_id, agent_archived,
          view_mode, viewport_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            boardId,
            String(record.title || '溯流证据墙').slice(0, 64),
            String(record.workspaceRoot || ''),
            String(record.originFilePath || ''),
            String(record.originFileName || ''),
            nullableInt(record.originLineStart),
            nullableInt(record.originLineEnd),
            String(record.originSurface || 'preview'),
            String(record.originSelection || '').slice(0, 8000),
            String(record.originPrompt || '').slice(0, 2000),
            String(record.originNodeId || 'origin'),
            String(record.synthesisText || '').slice(0, 1000),
            JSON.stringify(sanitizeExtraFiles(record.extraFiles)),
            record.auditEnabled ? 1 : 0,
            String(record.modelSpec || ''),
            agentSessionId,
            record.agentArchived === false ? 0 : 1,
            sanitizeViewMode(record.viewMode),
            JSON.stringify(sanitizeViewport(record.viewport)),
            createdAt,
            updatedAt,
          ],
        )

        for (const node of Array.isArray(record.nodes) ? record.nodes : []) {
          insertNodeSync(boardId, node, ts)
        }
        for (const edge of Array.isArray(record.edges) ? record.edges : []) {
          insertEdgeSync(boardId, edge, ts)
        }
      })

      if (agentSessionId) {
        sessionToBoard.set(agentSessionId, boardId)
      }
      await atomicWriteDb(db)
      await writeHiddenIndexAtomic()
      return readBoardFullSync(boardId)
    })
  }

  async function updateBoard(boardId, patch = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const cleanId = String(boardId || '').trim()
      if (!cleanId) return null
      const prevRow = queryOne(db, 'SELECT * FROM upstream_boards WHERE board_id = ?', [cleanId])
      if (!prevRow) return null
      const prev = mapBoardRow(prevRow)
      const ts = now()

      const nextTitle =
        typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim().slice(0, 64) : prev.title
      const nextSynthesis =
        typeof patch.synthesisText === 'string' ? patch.synthesisText.trim().slice(0, 1000) : prev.synthesisText
      const nextExtraFiles = Array.isArray(patch.extraFiles) ? sanitizeExtraFiles(patch.extraFiles) : prev.extraFiles
      const nextAuditEnabled = typeof patch.auditEnabled === 'boolean' ? patch.auditEnabled : prev.auditEnabled
      const nextModelSpec = typeof patch.modelSpec === 'string' ? patch.modelSpec.trim() : prev.modelSpec
      const nextAgentSessionId =
        typeof patch.agentSessionId === 'string' ? patch.agentSessionId.trim() : prev.agentSessionId
      const nextAgentArchived = typeof patch.agentArchived === 'boolean' ? patch.agentArchived : prev.agentArchived
      const nextViewMode = typeof patch.viewMode === 'string' ? sanitizeViewMode(patch.viewMode) : prev.viewMode
      const nextViewport =
        patch.viewport && typeof patch.viewport === 'object' ? sanitizeViewport(patch.viewport) : prev.viewport

      db.run(
        `UPDATE upstream_boards SET
          title = ?, synthesis_text = ?, extra_files_json = ?, audit_enabled = ?,
          model_spec = ?, agent_session_id = ?, agent_archived = ?,
          view_mode = ?, viewport_json = ?, updated_at = ?
         WHERE board_id = ?`,
        [
          nextTitle,
          nextSynthesis,
          JSON.stringify(nextExtraFiles),
          nextAuditEnabled ? 1 : 0,
          nextModelSpec,
          nextAgentSessionId,
          nextAgentArchived ? 1 : 0,
          nextViewMode,
          JSON.stringify(nextViewport),
          ts,
          cleanId,
        ],
      )

      let hiddenChanged = false
      if (prev.agentSessionId && prev.agentSessionId !== nextAgentSessionId) {
        if (sessionToBoard.get(prev.agentSessionId) === cleanId) {
          sessionToBoard.delete(prev.agentSessionId)
          hiddenChanged = true
        }
      }
      if (nextAgentSessionId && sessionToBoard.get(nextAgentSessionId) !== cleanId) {
        sessionToBoard.set(nextAgentSessionId, cleanId)
        hiddenChanged = true
      }

      await atomicWriteDb(db)
      if (hiddenChanged) await writeHiddenIndexAtomic()
      const updated = queryOne(db, 'SELECT * FROM upstream_boards WHERE board_id = ?', [cleanId])
      return mapBoardRow(updated)
    })
  }

  async function upsertNodesAndEdges(boardId, payload = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const cleanId = String(boardId || '').trim()
      if (!cleanId) return null
      const exists = queryOne(db, 'SELECT board_id FROM upstream_boards WHERE board_id = ?', [cleanId])
      if (!exists) return null
      const ts = now()
      runInTransaction(db, () => {
        for (const node of Array.isArray(payload.nodes) ? payload.nodes : []) {
          insertNodeSync(cleanId, node, ts)
        }
        for (const edge of Array.isArray(payload.edges) ? payload.edges : []) {
          insertEdgeSync(cleanId, edge, ts)
        }
        db.run('UPDATE upstream_boards SET updated_at = ? WHERE board_id = ?', [ts, cleanId])
      })
      await atomicWriteDb(db)
      return readBoardFullSync(cleanId)
    })
  }

  async function updateNode(boardId, nodeId, patch = {}) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const cleanBoard = String(boardId || '').trim()
      const cleanNode = String(nodeId || '').trim()
      if (!cleanBoard || !cleanNode) return null
      const prevRow = queryOne(db, 'SELECT * FROM upstream_nodes WHERE board_id = ? AND node_id = ?', [
        cleanBoard,
        cleanNode,
      ])
      if (!prevRow) return null
      const prev = mapNodeRow(prevRow)
      const ts = now()

      const nextLabel =
        typeof patch.label === 'string' && patch.label.trim() ? patch.label.trim().slice(0, 48) : prev.label
      const nextBrief = typeof patch.brief35 === 'string' ? patch.brief35.slice(0, 80) : prev.brief35
      const nextSummary = typeof patch.summary150 === 'string' ? patch.summary150.slice(0, 320) : prev.summary150
      const nextUnderstood = typeof patch.understood === 'boolean' ? patch.understood : prev.understood
      const nextExpanded = typeof patch.expanded === 'boolean' ? patch.expanded : prev.expanded
      const nextCollapsed = typeof patch.collapsedBranch === 'boolean' ? patch.collapsedBranch : prev.collapsedBranch
      const nextPosX = patch.posX !== undefined ? nullableReal(patch.posX) : prev.posX
      const nextPosY = patch.posY !== undefined ? nullableReal(patch.posY) : prev.posY
      const nextPosManual = typeof patch.posManual === 'boolean' ? patch.posManual : prev.posManual

      runInTransaction(db, () => {
        db.run(
          `UPDATE upstream_nodes SET
          label = ?, brief_35 = ?, summary_150 = ?,
          understood = ?, expanded = ?, collapsed_branch = ?,
          pos_x = ?, pos_y = ?, pos_manual = ?
         WHERE board_id = ? AND node_id = ?`,
          [
            nextLabel,
            nextBrief,
            nextSummary,
            nextUnderstood ? 1 : 0,
            nextExpanded ? 1 : 0,
            nextCollapsed ? 1 : 0,
            nextPosX,
            nextPosY,
            nextPosManual ? 1 : 0,
            cleanBoard,
            cleanNode,
          ],
        )
        db.run('UPDATE upstream_boards SET updated_at = ? WHERE board_id = ?', [ts, cleanBoard])
      })
      await atomicWriteDb(db)
      const row = queryOne(db, 'SELECT * FROM upstream_nodes WHERE board_id = ? AND node_id = ?', [
        cleanBoard,
        cleanNode,
      ])
      return mapNodeRow(row)
    })
  }

  async function updateNodePositions(boardId, positions = []) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const cleanBoard = String(boardId || '').trim()
      if (!cleanBoard) return false
      const exists = queryOne(db, 'SELECT board_id FROM upstream_boards WHERE board_id = ?', [cleanBoard])
      if (!exists) return false
      const ts = now()
      runInTransaction(db, () => {
        for (const item of Array.isArray(positions) ? positions : []) {
          if (!item || !item.nodeId) continue
          db.run('UPDATE upstream_nodes SET pos_x = ?, pos_y = ?, pos_manual = ? WHERE board_id = ? AND node_id = ?', [
            nullableReal(item.posX),
            nullableReal(item.posY),
            item.posManual === false ? 0 : 1,
            cleanBoard,
            String(item.nodeId),
          ])
        }
        db.run('UPDATE upstream_boards SET updated_at = ? WHERE board_id = ?', [ts, cleanBoard])
      })
      await atomicWriteDb(db)
      return true
    })
  }

  async function deleteNode(boardId, nodeId) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const cleanBoard = String(boardId || '').trim()
      const cleanNode = String(nodeId || '').trim()
      if (!cleanBoard || !cleanNode) return false
      const boardRow = queryOne(db, 'SELECT origin_node_id FROM upstream_boards WHERE board_id = ?', [cleanBoard])
      if (!boardRow) return false
      if (String(boardRow.origin_node_id || '') === cleanNode) return false
      const existing = queryOne(db, 'SELECT node_id FROM upstream_nodes WHERE board_id = ? AND node_id = ?', [
        cleanBoard,
        cleanNode,
      ])
      if (!existing) return false
      runInTransaction(db, () => {
        db.run('DELETE FROM upstream_edges WHERE board_id = ? AND (from_node_id = ? OR to_node_id = ?)', [
          cleanBoard,
          cleanNode,
          cleanNode,
        ])
        db.run('DELETE FROM upstream_nodes WHERE board_id = ? AND node_id = ?', [cleanBoard, cleanNode])
        db.run('UPDATE upstream_boards SET updated_at = ? WHERE board_id = ?', [now(), cleanBoard])
      })
      await atomicWriteDb(db)
      return true
    })
  }

  async function deleteBoard(boardId) {
    return runSerializedWrite(async () => {
      await ensureReady()
      const cleanId = String(boardId || '').trim()
      if (!cleanId) return { deleted: false, agentSessionId: '' }
      const row = queryOne(db, 'SELECT agent_session_id FROM upstream_boards WHERE board_id = ?', [cleanId])
      if (!row) return { deleted: false, agentSessionId: '' }
      const sid = String(row.agent_session_id || '').trim()
      runInTransaction(db, () => {
        db.run('DELETE FROM upstream_edges WHERE board_id = ?', [cleanId])
        db.run('DELETE FROM upstream_nodes WHERE board_id = ?', [cleanId])
        db.run('DELETE FROM upstream_boards WHERE board_id = ?', [cleanId])
      })
      if (sid) sessionToBoard.delete(sid)
      for (const [k, v] of sessionToBoard.entries()) {
        if (v === cleanId) sessionToBoard.delete(k)
      }
      await atomicWriteDb(db)
      await writeHiddenIndexAtomic()
      return { deleted: true, agentSessionId: sid }
    })
  }

  async function getAllSessionIds() {
    const ids = new Set(sessionToBoard.keys())
    if (db || fs.existsSync(dbPath)) {
      await ensureReady()
      const rows = queryAll(
        db,
        "SELECT agent_session_id FROM upstream_boards WHERE agent_session_id IS NOT NULL AND agent_session_id != ''",
      )
      for (const row of rows) {
        const sid = String(row.agent_session_id || '').trim()
        if (sid) ids.add(sid)
      }
    }
    return Array.from(ids)
  }

  async function getStats() {
    let exists = false
    let sizeBytes = 0
    try {
      const st = await fsp.stat(dbPath)
      exists = st.isFile()
      sizeBytes = st.size
    } catch {
      exists = false
    }
    let boardCount = 0
    let nodeCount = 0
    let edgeCount = 0
    if (db || exists) {
      await ensureReady()
      const b = queryOne(db, 'SELECT COUNT(*) AS c FROM upstream_boards')
      const n = queryOne(db, 'SELECT COUNT(*) AS c FROM upstream_nodes')
      const e = queryOne(db, 'SELECT COUNT(*) AS c FROM upstream_edges')
      boardCount = Number(b && b.c) || 0
      nodeCount = Number(n && n.c) || 0
      edgeCount = Number(e && e.c) || 0
    }
    return {
      dbPath,
      exists,
      sizeBytes,
      boardCount,
      nodeCount,
      edgeCount,
      hiddenSessionCount: sessionToBoard.size,
    }
  }

  async function resetAll() {
    return runSerializedWrite(async () => {
      const sessionIds = new Set(sessionToBoard.keys())
      let clearedBoards = 0
      let clearedNodes = 0
      let clearedEdges = 0
      if (db || fs.existsSync(dbPath)) {
        await ensureReady()
        const rows = queryAll(
          db,
          "SELECT agent_session_id FROM upstream_boards WHERE agent_session_id IS NOT NULL AND agent_session_id != ''",
        )
        for (const r of rows) {
          const sid = String(r.agent_session_id || '').trim()
          if (sid) sessionIds.add(sid)
        }
        const b = queryOne(db, 'SELECT COUNT(*) AS c FROM upstream_boards')
        const n = queryOne(db, 'SELECT COUNT(*) AS c FROM upstream_nodes')
        const e = queryOne(db, 'SELECT COUNT(*) AS c FROM upstream_edges')
        clearedBoards = Number(b && b.c) || 0
        clearedNodes = Number(n && n.c) || 0
        clearedEdges = Number(e && e.c) || 0
        runInTransaction(db, () => {
          db.run('DELETE FROM upstream_edges')
          db.run('DELETE FROM upstream_nodes')
          db.run('DELETE FROM upstream_boards')
        })
        await atomicWriteDb(db)
      }
      sessionToBoard.clear()
      await writeHiddenIndexAtomic().catch(() => {})
      return {
        clearedBoards,
        clearedNodes,
        clearedEdges,
        sessionIds: Array.from(sessionIds),
      }
    })
  }

  async function close() {
    closed = true
    const pendingInit = initPromise
    if (pendingInit) {
      await pendingInit.catch(() => {})
    }
    await writeChain.catch(() => {})
    if (db) {
      try {
        db.close()
      } catch {
        /* ignore */
      }
      db = null
    }
    initPromise = null
  }

  return {
    ensureReady,
    isInitialized: () => Boolean(db),
    getDbPath: () => dbPath,
    getUpstreamDir: () => upstreamDir,
    registerHiddenSession,
    unregisterHiddenSession,
    isHiddenSession,
    getHiddenSessionIds,
    getHiddenSessionIdSet,
    getBySessionId,
    listBoards,
    getBoard,
    createBoard,
    updateBoard,
    upsertNodesAndEdges,
    updateNode,
    updateNodePositions,
    deleteNode,
    deleteBoard,
    getAllSessionIds,
    getStats,
    resetAll,
    close,
  }
}

/**
 * Unified Internal Workspace Tree & Disposable Session Cleaner.
 *
 * Disk layout under `<DATA_DIR>/internal-workspace/`:
 * - `<DATA_DIR>/internal-workspace`             -> Root workspace ("匹诺曹桌面（内部）")
 *   - `<DATA_DIR>/internal-workspace/supervisor` -> Child workspace ("AI 总管")
 *   - `<DATA_DIR>/internal-workspace/toaster`    -> Child workspace ("面包机")
 *     - `runs/<jobId>/`                          -> Isolated per-job staging/cwd
 *   - `<DATA_DIR>/internal-workspace/temp`       -> Child workspace ("临时与试运行")
 *     - `runs/<jobId>/`                          -> Ephemeral test-run staging/cwd
 *
 * Registering the parent + nested child folders in DSH `workspaceRegistry` lets
 * DSH's native workspace tree group every plugin background session neatly
 * instead of spawning orphan "无工作区" sessions, while the Pinocchio plugin
 * hides the entire tree by default (controlled by `settings.ai.showInternalWorkspaces`).
 *
 * Zero module-level mutable state.
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { touchMapLru } from './bounded-map.js'
import { readWorkspacePath } from './host-compat.js'
import { rawFs, rawFsp } from './raw-fs.js'

const MAX_ARCHIVED_SEQ_PER_KIND = 1000
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9._-]+$/

export const INTERNAL_WORKSPACE_DIRNAME = 'internal-workspace'
export const INTERNAL_WORKSPACE_MARKER = '.dsh-pinocchio-internal.json'
export const LEGACY_SUPERVISOR_DIRNAME = 'supervisor-router'
export const LEGACY_TOASTER_RUNS_DIRNAME = 'toaster-runs'

export const INTERNAL_WORKSPACE_SPEC = Object.freeze({
  root: Object.freeze({ kind: 'root', subpath: '', title: '匹诺曹桌面（内部）' }),
  supervisor: Object.freeze({ kind: 'supervisor', subpath: 'supervisor', title: 'AI 总管' }),
  toaster: Object.freeze({ kind: 'toaster', subpath: 'toaster', title: '面包机' }),
  prism: Object.freeze({ kind: 'prism', subpath: 'prism', title: '棱镜' }),
  temp: Object.freeze({ kind: 'temp', subpath: 'temp', title: '临时与试运行' }),
})

function normalizeSlashPath(value) {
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

function isInsideRoot(targetPath, rootDir) {
  const target = normalizeSlashPath(targetPath)
  const root = normalizeSlashPath(rootDir)
  if (!target || !root) return false
  if (target === root) return true
  const prefix = root.endsWith('/') ? root : root + '/'
  return target.startsWith(prefix)
}

export function internalWorkspaceRootDir(dataDir) {
  if (!dataDir || typeof dataDir !== 'string' || !dataDir.trim()) return ''
  return path.resolve(dataDir, INTERNAL_WORKSPACE_DIRNAME)
}

export function internalChildDir(dataDir, kind) {
  const root = internalWorkspaceRootDir(dataDir)
  if (!root) return ''
  const spec = INTERNAL_WORKSPACE_SPEC[kind]
  if (!spec || !spec.subpath) return root
  return path.join(root, spec.subpath)
}

function sanitizeRunId(raw) {
  const id = String(raw || '').trim()
  if (!id || id === '.' || id === '..' || !SAFE_RUN_ID_RE.test(id)) return ''
  return id
}

export function internalToasterRunDir(dataDir, jobId) {
  const base = internalChildDir(dataDir, 'toaster')
  const safeId = sanitizeRunId(jobId)
  if (!base || !safeId) return ''
  return path.join(base, 'runs', safeId)
}

export function internalTempRunDir(dataDir, jobId) {
  const base = internalChildDir(dataDir, 'temp')
  const safeId = sanitizeRunId(jobId)
  if (!base || !safeId) return ''
  return path.join(base, 'runs', safeId)
}

export function internalPrismRunDir(dataDir, runId) {
  const base = internalChildDir(dataDir, 'prism')
  const safeId = sanitizeRunId(runId)
  if (!base || !safeId) return ''
  return path.join(base, 'runs', safeId)
}

export function legacySupervisorDir(dataDir) {
  if (!dataDir || typeof dataDir !== 'string' || !dataDir.trim()) return ''
  return path.resolve(dataDir, LEGACY_SUPERVISOR_DIRNAME)
}

export function legacyToasterRunsDir(dataDir) {
  if (!dataDir || typeof dataDir !== 'string' || !dataDir.trim()) return ''
  return path.resolve(dataDir, LEGACY_TOASTER_RUNS_DIRNAME)
}

export function isInternalWorkspacePath(targetPath, dataDir) {
  return isInsideRoot(targetPath, internalWorkspaceRootDir(dataDir))
}

export function isLegacySupervisorPath(targetPath, dataDir) {
  return isInsideRoot(targetPath, legacySupervisorDir(dataDir))
}

export function isLegacyToasterRunPath(targetPath, dataDir) {
  return isInsideRoot(targetPath, legacyToasterRunsDir(dataDir))
}

export function isAnySupervisorPath(targetPath, dataDir) {
  return (
    isInsideRoot(targetPath, internalChildDir(dataDir, 'supervisor')) || isLegacySupervisorPath(targetPath, dataDir)
  )
}

export function isAnyToasterRunPath(targetPath, dataDir) {
  return (
    isInsideRoot(targetPath, internalChildDir(dataDir, 'toaster')) ||
    isInsideRoot(targetPath, internalChildDir(dataDir, 'temp')) ||
    isLegacyToasterRunPath(targetPath, dataDir)
  )
}

export function isAnyPrismRunPath(targetPath, dataDir) {
  return isInsideRoot(targetPath, internalChildDir(dataDir, 'prism'))
}

export function isAnyInternalPath(targetPath, dataDir) {
  return (
    isInternalWorkspacePath(targetPath, dataDir) ||
    isLegacySupervisorPath(targetPath, dataDir) ||
    isLegacyToasterRunPath(targetPath, dataDir) ||
    isAnyPrismRunPath(targetPath, dataDir)
  )
}

export function allHiddenInternalRoots(dataDir) {
  return [internalWorkspaceRootDir(dataDir), legacySupervisorDir(dataDir), legacyToasterRunsDir(dataDir)].filter(
    Boolean,
  )
}

const STRUCTURAL_INTERNAL_SEG_RE = /(^|\/)(internal-workspace|supervisor-router|toaster-runs)(\/|$)/

/**
 * Root-agnostic structural check for plugin internal workspace trees (current,
 * relocated, or legacy plugin directories) without hardcoding any fixed AppData path.
 */
export function isStructuralInternalPath(targetPath) {
  const norm = normalizeSlashPath(targetPath)
  if (!norm) return false
  return STRUCTURAL_INTERNAL_SEG_RE.test(norm)
}

/**
 * Check whether `targetPath` or one of its ancestors (up to `maxDepth` hops)
 * carries `INTERNAL_WORKSPACE_MARKER`. Caches per-directory direct marker
 * existence (never depth-limited walk outcomes) in a caller-provided per-request
 * Map so a deep path exceeding `maxDepth` can never poison shallower ancestors.
 */
export function hasInternalMarkerInAncestors(
  targetPath,
  { maxDepth = 4, existsSync = rawFs.existsSync, cache = null } = {},
) {
  const raw = String(targetPath == null ? '' : targetPath).trim()
  if (!raw || !path.isAbsolute(raw) || typeof existsSync !== 'function') return false
  let cur
  try {
    cur = path.resolve(raw)
  } catch {
    return false
  }
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    const key = normalizeSlashPath(cur)
    if (!key) break
    let hasDirect = false
    if (cache && cache.has(key)) {
      hasDirect = cache.get(key) === true
    } else {
      try {
        hasDirect = Boolean(existsSync(path.join(cur, INTERNAL_WORKSPACE_MARKER)))
      } catch {
        hasDirect = false
      }
      if (cache) cache.set(key, hasDirect)
    }
    if (hasDirect) return true
    const parent = path.dirname(cur)
    if (!parent || parent === cur) break
    cur = parent
  }
  return false
}

/**
 * Multi-signal internal workspace classifier (path-root agnostic):
 * 1. Dynamic registered IDs from `internalWorkspaces` (`knownWorkspaceIds`);
 * 2. Active configured roots (`extraRoots`);
 * 3. Ancestor marker file `.dsh-pinocchio-internal.json` (survives custom dir moves);
 * 4. Structural internal tree segments (`internal-workspace`, `supervisor-router`, `toaster-runs`);
 * 5. Workspace tree parent-child & path-descendant propagation.
 */
export function classifyInternalWorkspaces(workspaces, options = {}) {
  const list = Array.isArray(workspaces) ? workspaces : []
  const knownIds = new Set()
  for (const id of options.knownWorkspaceIds instanceof Set
    ? options.knownWorkspaceIds
    : Array.isArray(options.knownWorkspaceIds)
      ? options.knownWorkspaceIds
      : []) {
    const clean = String(id || '').trim()
    if (clean) knownIds.add(clean)
  }

  const rootKeys = []
  const seenRoot = new Set()
  const addRoot = (rawPath) => {
    const k = normalizeSlashPath(rawPath)
    if (k && !seenRoot.has(k)) {
      seenRoot.add(k)
      rootKeys.push(k)
    }
  }
  for (const r of options.extraRoots instanceof Set
    ? options.extraRoots
    : Array.isArray(options.extraRoots)
      ? options.extraRoots
      : []) {
    addRoot(r)
  }

  const checkMarker = options.checkMarker !== false
  const existsSync = typeof options.existsSync === 'function' ? options.existsSync : rawFs.existsSync
  const maxMarkerDepth = Math.max(0, Math.floor(Number(options.maxMarkerDepth ?? 4) || 0))
  const markerCache = new Map()

  const pathUnderAnyRoot = (normPath) => {
    if (!normPath) return false
    for (const r of rootKeys) {
      if (normPath === r || normPath.startsWith(`${r}/`)) return true
    }
    return false
  }

  const normalized = list
    .filter((w) => w && typeof w === 'object')
    .map((w) => {
      const id = String(w.id || w.workspaceId || w.path || '').trim()
      const altId = w.workspaceId && w.id && String(w.workspaceId) !== String(w.id) ? String(w.workspaceId).trim() : ''
      const parentId = String(w.parentWorkspaceId || w.parentId || '').trim()
      const rawPath = typeof w.path === 'string' ? w.path : ''
      const pathKey = normalizeSlashPath(rawPath)
      return { id, altId, parentId, rawPath, pathKey }
    })

  const internalWorkspaceIds = new Set()
  const markInternal = (entry) => {
    let changed = false
    if (entry.id && !internalWorkspaceIds.has(entry.id)) {
      internalWorkspaceIds.add(entry.id)
      changed = true
    }
    if (entry.altId && !internalWorkspaceIds.has(entry.altId)) {
      internalWorkspaceIds.add(entry.altId)
      changed = true
    }
    if (entry.pathKey && !seenRoot.has(entry.pathKey)) {
      seenRoot.add(entry.pathKey)
      rootKeys.push(entry.pathKey)
      changed = true
    }
    return changed
  }

  // Initial pass: Signals 1, 2, 3
  for (const entry of normalized) {
    const byId = (entry.id && knownIds.has(entry.id)) || (entry.altId && knownIds.has(entry.altId))
    const byRoot = pathUnderAnyRoot(entry.pathKey)
    const byStruct = isStructuralInternalPath(entry.rawPath)
    const byMarker =
      checkMarker && !byId && !byRoot && !byStruct
        ? hasInternalMarkerInAncestors(entry.rawPath, { maxDepth: maxMarkerDepth, existsSync, cache: markerCache })
        : false
    if (byId || byRoot || byStruct || byMarker) {
      markInternal(entry)
    }
  }

  // Fixed-point pass: Signal 4 (workspace-tree parent/descendant inheritance)
  let changed = true
  let guard = 0
  while (changed && guard < 16) {
    changed = false
    guard += 1
    for (const entry of normalized) {
      if (entry.id && internalWorkspaceIds.has(entry.id)) continue
      if ((entry.parentId && internalWorkspaceIds.has(entry.parentId)) || pathUnderAnyRoot(entry.pathKey)) {
        if (markInternal(entry)) changed = true
      }
    }
  }

  function isInternalPath(rawPath) {
    if (!rawPath) return false
    const k = normalizeSlashPath(rawPath)
    if (!k) return false
    if (pathUnderAnyRoot(k)) return true
    if (isStructuralInternalPath(rawPath)) return true
    if (
      checkMarker &&
      hasInternalMarkerInAncestors(rawPath, { maxDepth: maxMarkerDepth, existsSync, cache: markerCache })
    ) {
      return true
    }
    return false
  }

  return {
    internalWorkspaceIds,
    internalPathKeys: rootKeys,
    isInternalPath,
  }
}

function resolveDep(dep) {
  return typeof dep === 'function' ? dep() : dep || null
}

function makeTimeoutSignal(ms) {
  try {
    return AbortSignal.timeout(ms)
  } catch {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), ms)
    if (typeof timer.unref === 'function') timer.unref()
    return ac.signal
  }
}

export function createInternalWorkspaceManager(deps = {}) {
  const dataDir = String(deps.dataDir || '').trim()
  if (!dataDir) throw new Error('createInternalWorkspaceManager: dataDir 不能为空')

  const workspaceRegistry = () => resolveDep(deps.workspaceRegistry)
  const workspaceViews = typeof deps.workspaceViews === 'function' ? deps.workspaceViews : () => []
  const workspaceController = () => resolveDep(deps.workspaceController)
  const sessionPersistence = () => resolveDep(deps.sessionPersistence)
  const sessionController = () => resolveDep(deps.sessionController)
  const stopPump = typeof deps.stopPump === 'function' ? deps.stopPump : () => {}
  const markPurged = typeof deps.markPurged === 'function' ? deps.markPurged : async () => {}
  const isPurged = typeof deps.isPurged === 'function' ? deps.isPurged : () => false
  const isTrashed = typeof deps.isTrashed === 'function' ? deps.isTrashed : () => false
  const isProtectedSession = typeof deps.isProtectedSession === 'function' ? deps.isProtectedSession : () => false
  const discoverDescendants = typeof deps.discoverDescendants === 'function' ? deps.discoverDescendants : async () => []
  const onWorkspaceStateChanged =
    typeof deps.onWorkspaceStateChanged === 'function' ? deps.onWorkspaceStateChanged : () => {}
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}

  // Per-kind in-flight registration promises to avoid duplicate creates under concurrency.
  const inFlight = new Map()
  const cachedIds = new Map() // kind -> workspaceId
  const archivedSeqByKind = new Map() // kind -> Map<sessionId, seq>
  let archivedSeqCounter = 0

  const safeRunRoots = [
    path.join(internalChildDir(dataDir, 'toaster'), 'runs'),
    path.join(internalChildDir(dataDir, 'temp'), 'runs'),
    path.join(internalChildDir(dataDir, 'prism'), 'runs'),
    legacyToasterRunsDir(dataDir),
  ].filter(Boolean)

  const rootDirAbs = internalWorkspaceRootDir(dataDir)
  let rootMarkerEnsured = false
  function ensureRootMarkerSync(dirPath) {
    if (rootMarkerEnsured || !dirPath) return
    const markerPath = path.join(dirPath, INTERNAL_WORKSPACE_MARKER)
    try {
      if (rawFs.existsSync(markerPath)) {
        rootMarkerEnsured = true
        return
      }
      if (rawFs.existsSync(dirPath)) {
        rawFs.writeFileSync(
          markerPath,
          JSON.stringify({ schema: 1, kind: 'internal-workspace-root', plugin: 'dsh-pinocchio' }) + '\n',
          { flag: 'wx', encoding: 'utf8' },
        )
        rootMarkerEnsured = true
      }
    } catch (err) {
      if (err && err.code === 'EEXIST') rootMarkerEnsured = true
    }
  }
  // Best-effort eager marker write if the internal workspace root already exists on disk at cold-start.
  ensureRootMarkerSync(rootDirAbs)

  function isStrictlyInside(parentAbs, childAbs) {
    const rel = path.relative(parentAbs, childAbs)
    return Boolean(rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
  }

  async function safeRemoveRunDir(dirPath) {
    const raw = String(dirPath || '').trim()
    if (!raw || !path.isAbsolute(raw)) return false
    const absTarget = path.resolve(raw)
    const matchedRoot = safeRunRoots.find((root) => isStrictlyInside(path.resolve(root), absTarget))
    if (!matchedRoot) {
      onLog({ event: 'internal-run-dir-rm-blocked', dirPath: raw, reason: 'outside-safe-run-roots' })
      return false
    }
    try {
      const realRoot = await rawFsp.realpath(path.resolve(matchedRoot))
      const stat = await rawFsp.lstat(absTarget)
      if (!stat || stat.isSymbolicLink()) {
        onLog({ event: 'internal-run-dir-rm-blocked', dirPath: raw, reason: 'symlink-rejected' })
        return false
      }
      const realTarget = await rawFsp.realpath(absTarget)
      if (!isStrictlyInside(realRoot, realTarget)) {
        onLog({ event: 'internal-run-dir-rm-blocked', dirPath: raw, reason: 'realpath-escape' })
        return false
      }
      await rawFsp.rm(realTarget, { recursive: true, force: true })
      return true
    } catch {
      return false
    }
  }

  async function findOrCreateWorkspace(dirPath, title) {
    await fsp.mkdir(dirPath, { recursive: true })
    const registry = workspaceRegistry()
    if (!registry) return { dir: dirPath, workspaceId: null, entity: null }

    const normTarget = normalizeSlashPath(dirPath)
    let entity = null

    if (typeof registry.resolveByPath === 'function') {
      try {
        const hit = await registry.resolveByPath(dirPath)
        const hitPath = readWorkspacePath(hit, registry)
        if (hit && (!hitPath || normalizeSlashPath(hitPath) === normTarget)) {
          entity = hit
        }
      } catch {
        /* fall through */
      }
    }

    if (!entity && typeof registry.list === 'function') {
      try {
        const list = registry.list() || []
        const exact = list.find((w) => {
          const p = readWorkspacePath(w, registry)
          return Boolean(p && normalizeSlashPath(p) === normTarget)
        })
        if (exact) entity = exact
      } catch {
        /* fall through */
      }
    }

    if (!entity && typeof registry.create === 'function') {
      try {
        entity = await registry.create(dirPath, title)
      } catch (error) {
        onLog({
          event: 'internal-workspace-create-warn',
          dirPath,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }

    const workspaceId = entity ? String(entity.id || entity.workspaceId || '') || null : null
    return { dir: dirPath, workspaceId, entity }
  }

  async function ensureWorkspace(kind = 'root') {
    const spec = INTERNAL_WORKSPACE_SPEC[kind] || INTERNAL_WORKSPACE_SPEC.root
    if (inFlight.has(spec.kind)) return inFlight.get(spec.kind)

    const task = (async () => {
      // Always ensure parent root workspace is registered first so DSH builds the nested tree cleanly.
      const rootDir = internalWorkspaceRootDir(dataDir)
      const rootRes = await findOrCreateWorkspace(rootDir, INTERNAL_WORKSPACE_SPEC.root.title)
      if (rootRes.workspaceId) cachedIds.set('root', rootRes.workspaceId)
      // Drop an idempotent marker file once in rootDir so custom/relocated internal roots remain recognizable.
      ensureRootMarkerSync(rootDir)

      if (spec.kind === 'root') return rootRes

      const childDir = internalChildDir(dataDir, spec.kind)
      const childRes = await findOrCreateWorkspace(childDir, spec.title)
      if (childRes.workspaceId) cachedIds.set(spec.kind, childRes.workspaceId)
      return childRes
    })()

    inFlight.set(spec.kind, task)
    try {
      return await task
    } finally {
      if (inFlight.get(spec.kind) === task) inFlight.delete(spec.kind)
    }
  }

  async function attachSessionTo(kind, sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return { ok: false, attached: false }
    const ws = await ensureWorkspace(kind)
    let attached = false
    if (ws && ws.entity && typeof ws.entity.attachSession === 'function') {
      try {
        await ws.entity.attachSession(sid)
        attached = true
      } catch (error) {
        onLog({
          event: 'internal-workspace-attach-warn',
          kind,
          sessionId: sid,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }
    return { ok: true, attached, workspaceId: ws ? ws.workspaceId : null, dir: ws ? ws.dir : '' }
  }

  async function detachSessionFromKind(kind, sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return false
    const ws = await ensureWorkspace(kind).catch(() => null)
    const registry = workspaceRegistry()
    const candidates = []
    if (ws && ws.entity) candidates.push(ws.entity)
    const normDir = ws && ws.dir ? normalizeSlashPath(ws.dir) : ''
    if (registry && typeof registry.list === 'function') {
      try {
        for (const item of registry.list() || []) {
          if (!item || candidates.includes(item)) continue
          const itemPath = readWorkspacePath(item, registry)
          const sameId = ws && ws.workspaceId && String(item.id || item.workspaceId || '') === ws.workspaceId
          const samePath = normDir && itemPath && normalizeSlashPath(itemPath) === normDir
          const hasMember = Array.isArray(item.sessionIds) && item.sessionIds.includes(sid)
          if (
            sameId ||
            samePath ||
            (hasMember && itemPath && isInsideRoot(itemPath, internalChildDir(dataDir, kind)))
          ) {
            candidates.push(item)
          }
        }
      } catch {
        /* ignore */
      }
    }
    let detached = false
    for (const candidate of candidates) {
      if (typeof candidate.detachSession !== 'function') continue
      try {
        await candidate.detachSession(sid)
        detached = true
      } catch (error) {
        onLog({
          event: 'internal-workspace-detach-warn',
          kind,
          sessionId: sid,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }
    return detached
  }

  /**
   * Detach a session from every non-internal (user) workspace in `workspaceRegistry`
   * that lists it (or matches `options.workspacePath`), without touching its `header.cwd`.
   */
  async function detachSessionFromAllUserWorkspaces(sessionId, options = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) return false
    const registry = workspaceRegistry()
    if (!registry) return false
    const candidates = []
    const seenIds = new Set()
    const addCandidate = (ws) => {
      if (!ws || candidates.includes(ws)) return
      const wsPath = readWorkspacePath(ws, registry)
      if (wsPath && isAnyInternalPath(wsPath, dataDir)) return
      const wid = String(ws.id || ws.workspaceId || '').trim()
      if (wid && seenIds.has(wid)) return
      if (wid) seenIds.add(wid)
      candidates.push(ws)
    }
    const wantedPath =
      options && typeof options.workspacePath === 'string' && options.workspacePath.trim()
        ? normalizeSlashPath(options.workspacePath)
        : ''
    const snapshotMatchIds = new Set()
    const snapshotMatchPaths = new Set()
    try {
      for (const view of Array.isArray(workspaceViews()) ? workspaceViews() : []) {
        if (!view) continue
        const viewPath = readWorkspacePath(view, registry)
        if (viewPath && isAnyInternalPath(viewPath, dataDir)) continue
        const hasMember = Array.isArray(view.sessionIds) && view.sessionIds.includes(sid)
        if (!hasMember) continue
        const vid = String(view.workspaceId || view.id || '').trim()
        if (vid) snapshotMatchIds.add(vid)
        if (viewPath) snapshotMatchPaths.add(normalizeSlashPath(viewPath))
      }
    } catch {
      /* best effort */
    }
    if (typeof registry.list === 'function') {
      try {
        for (const item of registry.list() || []) {
          if (!item) continue
          const itemPath = readWorkspacePath(item, registry)
          if (itemPath && isAnyInternalPath(itemPath, dataDir)) continue
          const iid = String(item.id || item.workspaceId || '').trim()
          const itemPathNorm = itemPath ? normalizeSlashPath(itemPath) : ''
          const hasMember = Array.isArray(item.sessionIds) && item.sessionIds.includes(sid)
          const samePath = Boolean(wantedPath && itemPathNorm === wantedPath)
          const inSnapshot = Boolean(
            (iid && snapshotMatchIds.has(iid)) || (itemPathNorm && snapshotMatchPaths.has(itemPathNorm)),
          )
          if (hasMember || samePath || inSnapshot) addCandidate(item)
        }
      } catch {
        /* ignore */
      }
    }
    if (typeof registry.get === 'function') {
      for (const vid of snapshotMatchIds) {
        if (seenIds.has(vid)) continue
        try {
          addCandidate(registry.get(vid))
        } catch {
          /* ignore */
        }
      }
    }
    if (wantedPath && candidates.length === 0 && typeof registry.resolveByPath === 'function') {
      try {
        addCandidate(await registry.resolveByPath(options.workspacePath))
      } catch {
        /* ignore */
      }
    }
    let detached = false
    for (const ws of candidates) {
      if (typeof ws.detachSession !== 'function') continue
      try {
        await ws.detachSession(sid)
        detached = true
      } catch (error) {
        onLog({
          event: 'user-workspace-detach-warn',
          sessionId: sid,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }
    return detached
  }

  /**
   * Isolate a disposable plugin session out of user workspaces into an internal
   * hidden child workspace (`temp` by default), optionally archiving it.
   * Never mutates the session's `header.cwd`.
   *
   * On DSH 0.4.0+, `WorkspaceEntity.attachSession` enforces exclusive single-owner
   * membership (`WORKSPACE_SESSION_OWNED`) and no longer restricts by `cwd`:
   * detach any current non-target owner first, attach to the internal target,
   * and roll back to the previous owner if attach fails so the session is never
   * stranded unattached.
   */
  async function isolateSessionToInternal(sessionId, kind = 'temp', options = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) return { ok: false, isolated: false, attached: false }
    const targetWs = await ensureWorkspace(kind)
    const targetId = targetWs && targetWs.workspaceId ? String(targetWs.workspaceId) : ''
    const registry = workspaceRegistry()

    let didAttach = false
    if (targetWs && targetWs.entity && typeof targetWs.entity.attachSession === 'function') {
      const alreadyOwnedByTarget = Array.isArray(targetWs.entity.sessionIds) && targetWs.entity.sessionIds.includes(sid)
      if (alreadyOwnedByTarget) {
        didAttach = true
      } else {
        const prevOwners = []
        const seenOwnerIds = new Set()
        const pushOwner = (ws) => {
          if (!ws || prevOwners.includes(ws)) return
          const wid = String(ws.id || ws.workspaceId || '').trim()
          if (targetId && wid === targetId) return
          if (wid && seenOwnerIds.has(wid)) return
          if (wid) seenOwnerIds.add(wid)
          prevOwners.push(ws)
        }
        if (registry && typeof registry.resolveBySession === 'function') {
          try {
            pushOwner(registry.resolveBySession(sid))
          } catch {
            /* ignore */
          }
        }
        if (registry && typeof registry.list === 'function') {
          try {
            for (const item of registry.list() || []) {
              if (item && Array.isArray(item.sessionIds) && item.sessionIds.includes(sid)) pushOwner(item)
            }
          } catch {
            /* ignore */
          }
        }
        const detachedOwners = []
        for (const owner of prevOwners) {
          if (typeof owner.detachSession !== 'function') continue
          try {
            await owner.detachSession(sid)
            detachedOwners.push(owner)
          } catch {
            /* best effort */
          }
        }
        try {
          await targetWs.entity.attachSession(sid)
          didAttach = true
        } catch (error) {
          onLog({
            event: 'internal-workspace-attach-warn',
            kind,
            sessionId: sid,
            message: String((error && error.message) || error).slice(0, 160),
          })
          // Roll back to previous owner(s) so the session is never stranded unattached.
          for (const owner of detachedOwners) {
            if (typeof owner.attachSession === 'function') {
              await owner.attachSession(sid).catch(() => {})
            }
          }
        }
      }
    }

    if (didAttach) {
      await detachSessionFromAllUserWorkspaces(sid, options)
    }
    let archived = false
    if (options && options.archive === true) {
      const arc = await archiveAndUnpinSession(sid, String(options.reason || 'internal-isolate'))
      archived = arc.archived
    }
    return {
      ok: true,
      isolated: didAttach,
      attached: didAttach,
      archived,
      workspaceId: didAttach && targetWs ? targetWs.workspaceId : null,
    }
  }

  async function archiveAndUnpinSession(sessionId, reason = 'internal-archive') {
    const wc = workspaceController()
    let archived = false
    if (!wc) return { archived }
    if (typeof wc.archiveSession === 'function') {
      try {
        const res = await wc.archiveSession({ sessionId })
        archived = true
        if (res && Array.isArray(res.archivedSessionIds)) {
          onWorkspaceStateChanged({ archivedSessionIds: res.archivedSessionIds })
        }
      } catch (error) {
        onLog({
          event: 'disposable-session-archive-warn',
          sessionId,
          reason,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }
    if (typeof wc.unpinSession === 'function') {
      try {
        const res = await wc.unpinSession({ sessionId })
        if (res && Array.isArray(res.pinnedSessionIds)) {
          onWorkspaceStateChanged({ pinnedSessionIds: res.pinnedSessionIds })
        }
      } catch {
        /* best effort */
      }
    }
    return { archived }
  }

  function extractListedSessions(listed) {
    if (Array.isArray(listed)) return { ok: true, items: listed }
    if (listed && Array.isArray(listed.items)) return { ok: true, items: listed.items }
    if (listed && Array.isArray(listed.sessions)) return { ok: true, items: listed.sessions }
    return { ok: false, items: [] }
  }

  function recordArchivedSeq(kind, sessionId) {
    let seqMap = archivedSeqByKind.get(kind)
    if (!seqMap) {
      seqMap = new Map()
      archivedSeqByKind.set(kind, seqMap)
    }
    archivedSeqCounter += 1
    touchMapLru(seqMap, sessionId, archivedSeqCounter, MAX_ARCHIVED_SEQ_PER_KIND)
  }

  /**
   * Clean up one disposable session (e.g. unpromoted toaster run or test run).
   * - Stops any running attempt & passive follow pump.
   * - Uses native `sessionPersistence.delete(id)` whenever exposed by the Host.
   * - Otherwise detaches when `detachWorkspaceKind` is given (or keeps inside
   *   internal workspace), archives + unpins via `workspaceController`, and records
   *   tombstones in `purged-sessions.json` (never polluting Recycle Bin).
   * - Removes any associated temporary run directories on disk.
   */
  async function disposeDisposableSession(sessionId, options = {}) {
    const sid = String(sessionId || '').trim()
    const runDirs = Array.isArray(options.runDirs) ? options.runDirs.filter(Boolean) : []
    const reason = String(options.reason || 'disposable')

    let physicalDeleted = false
    let rootDeleted = false
    let archived = false
    const cleanedIds = []

    if (sid) {
      const scApi = sessionController()
      if (options.cancel !== false && scApi && typeof scApi.cancel === 'function') {
        try {
          await Promise.resolve(scApi.cancel({ sessionId: sid }, makeTimeoutSignal(5000)))
        } catch {
          /* ignore already-idle or missing session */
        }
      }

      let descendants = []
      try {
        const found = await discoverDescendants(sid)
        if (Array.isArray(found)) descendants = found.map((x) => String(x || '').trim()).filter(Boolean)
      } catch {
        /* best effort */
      }

      const treeIds = Array.from(new Set([sid].concat(descendants)))
      cleanedIds.push(...treeIds)

      for (const tid of treeIds) {
        try {
          stopPump(tid)
        } catch {
          /* ignore */
        }
      }

      const persistence = sessionPersistence()
      const deleteFn =
        persistence && typeof persistence.delete === 'function'
          ? (id) => persistence.delete(id)
          : scApi && typeof scApi.delete === 'function'
            ? (id) => scApi.delete({ sessionId: id }, makeTimeoutSignal(8000))
            : null
      if (deleteFn) {
        for (const tid of treeIds) {
          try {
            await deleteFn(tid)
            physicalDeleted = true
            if (tid === sid) rootDeleted = true
          } catch (error) {
            onLog({
              event: 'disposable-session-delete-warn',
              sessionId: tid,
              reason,
              message: String((error && error.message) || error).slice(0, 160),
            })
          }
        }
      }

      if (options.detachWorkspaceKind) {
        await detachSessionFromKind(options.detachWorkspaceKind, sid)
      }
      if (options.detachAllUserWorkspaces) {
        for (const tid of treeIds) {
          await detachSessionFromAllUserWorkspaces(tid, options)
        }
      }

      if (!rootDeleted) {
        if (!options.detachWorkspaceKind && options.attachFallbackKind) {
          // Pull orphan / unpromoted sessions into the internal `temp` child workspace BEFORE archiving
          // so they immediately leave user workspaces & DSH's "无工作区" section and archive cleanly.
          await attachSessionTo(options.attachFallbackKind, sid).catch(() => {})
        }
        const arcRes = await archiveAndUnpinSession(sid, reason)
        archived = arcRes.archived
      }

      try {
        await markPurged(treeIds)
      } catch (error) {
        onLog({
          event: 'disposable-session-purge-mark-warn',
          sessionId: sid,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }

    for (const dirPath of runDirs) {
      await safeRemoveRunDir(dirPath)
    }

    if (sid) {
      onLog({
        event: 'disposable-session-cleaned',
        sessionId: sid,
        count: cleanedIds.length,
        reason,
        physicalDeleted,
        archived,
      })
    }

    return {
      ok: true,
      sessionId: sid,
      cleanedIds,
      physicalDeleted,
      archived,
    }
  }

  /**
   * Archive a finished session inside `kind` without purging it, keeping at most
   * `keepArchived` (default 3) most recent archived sessions in that workspace
   * and disposing excess/previously-purged sessions via `disposeDisposableSession`.
   */
  async function archiveAndTrimSessions(kind, sessionId = '', options = {}) {
    const sid = String(sessionId || '').trim()
    const keepArchived = Number.isFinite(Number(options.keepArchived))
      ? Math.max(0, Math.round(Number(options.keepArchived)))
      : 3
    const runDirs = Array.isArray(options.runDirs) ? options.runDirs.filter(Boolean) : []
    const reason = String(options.reason || `${kind}-archive-trim`)
    const activeSet = new Set(
      (Array.isArray(options.activeSessionIds) ? options.activeSessionIds : [])
        .map((x) => String(x || '').trim())
        .filter(Boolean),
    )

    const scApi = sessionController()
    if (sid) {
      if (options.cancel !== false && scApi && typeof scApi.cancel === 'function') {
        try {
          await Promise.resolve(scApi.cancel({ sessionId: sid }, makeTimeoutSignal(5000)))
        } catch {
          /* ignore */
        }
      }
      let descendants = []
      try {
        const found = await discoverDescendants(sid)
        if (Array.isArray(found)) descendants = found.map((x) => String(x || '').trim()).filter(Boolean)
      } catch {
        /* best effort */
      }
      for (const tid of new Set([sid].concat(descendants))) {
        try {
          stopPump(tid)
        } catch {
          /* ignore */
        }
      }
      await attachSessionTo(kind, sid)
      await archiveAndUnpinSession(sid, reason)
      recordArchivedSeq(kind, sid)
    }

    for (const dirPath of runDirs) {
      await safeRemoveRunDir(dirPath)
    }

    const ws = await ensureWorkspace(kind).catch(() => null)
    const seqMap = archivedSeqByKind.get(kind) || new Map()
    let listSucceeded = false
    const metaById = new Map()
    const listedMatchingIds = []

    if (scApi && typeof scApi.list === 'function') {
      try {
        const rawListed = await scApi.list({}, makeTimeoutSignal(10000))
        const parsed = extractListedSessions(rawListed)
        listSucceeded = parsed.ok
        const targetWsId = ws && ws.workspaceId ? String(ws.workspaceId) : ''
        const targetDir = ws && ws.dir ? ws.dir : internalChildDir(dataDir, kind)
        for (const item of parsed.items) {
          if (!item) continue
          const itemId = String(item.sessionId || item.id || '').trim()
          if (!itemId) continue
          metaById.set(itemId, item)
          if (item.parentSessionId) continue
          const matchesWsId = targetWsId && String(item.workspaceId || '') === targetWsId
          const matchesCwd = targetDir && item.cwd && isInsideRoot(item.cwd, targetDir)
          if (matchesWsId || matchesCwd) {
            listedMatchingIds.push(itemId)
          }
        }
      } catch {
        listSucceeded = false
      }
    }

    const wsMemberIds =
      ws && ws.entity && Array.isArray(ws.entity.sessionIds)
        ? ws.entity.sessionIds.map((x) => String(x || '').trim()).filter(Boolean)
        : []
    const wsOrderById = new Map()
    wsMemberIds.forEach((id, idx) => {
      wsOrderById.set(id, idx)
    })

    const candidateSet = new Set()
    for (const id of wsMemberIds) candidateSet.add(id)
    for (const id of listedMatchingIds) candidateSet.add(id)
    for (const id of seqMap.keys()) candidateSet.add(id)

    const liveCandidates = []
    for (const candId of candidateSet) {
      if (!candId) continue
      const meta = metaById.get(candId) || null
      if (activeSet.has(candId) || (meta && meta.running === true) || isProtectedSession(candId)) continue
      if (isPurged(candId) || isTrashed(candId)) {
        // Never purge or count Stage-1 Recycle Bin items toward `keepArchived` (preserves lossless restore
        // and prevents trashed sessions from evicting living retained sessions).
        await detachSessionFromKind(kind, candId)
        seqMap.delete(candId)
        continue
      }
      const seq = seqMap.get(candId) || 0
      const metaTs = meta ? Math.max(Number(meta.updatedAt) || 0, Number(meta.createdAt) || 0) : 0
      const wsIdx = wsOrderById.has(candId) ? wsOrderById.get(candId) : -1
      liveCandidates.push({ id: candId, seq, metaTs, wsIdx })
    }

    liveCandidates.sort((a, b) => {
      const hasA = a.seq > 0 ? 1 : 0
      const hasB = b.seq > 0 ? 1 : 0
      if (hasA !== hasB) return hasB - hasA
      if (a.seq !== b.seq) return b.seq - a.seq
      if (a.metaTs !== b.metaTs) return b.metaTs - a.metaTs
      return b.wsIdx - a.wsIdx
    })

    const keptIds = liveCandidates.slice(0, keepArchived).map((c) => c.id)
    const excessIds = liveCandidates.slice(keepArchived).map((c) => c.id)

    for (const keepId of keptIds) {
      if (keepId === sid) continue
      const meta = metaById.get(keepId)
      if (!meta || meta.archived !== true) {
        await archiveAndUnpinSession(keepId, `${reason}-ensure-archived`)
      }
    }

    const purgedIds = []
    for (const oldSid of excessIds) {
      await disposeDisposableSession(oldSid, {
        reason: `${reason}-excess`,
        cancel: false,
        detachWorkspaceKind: kind,
      })
      seqMap.delete(oldSid)
      purgedIds.push(oldSid)
    }

    return {
      ok: true,
      sessionId: sid,
      keptIds,
      purgedIds,
      listSucceeded,
    }
  }

  return {
    rootDir: internalWorkspaceRootDir(dataDir),
    supervisorDir: internalChildDir(dataDir, 'supervisor'),
    toasterDir: internalChildDir(dataDir, 'toaster'),
    prismDir: internalChildDir(dataDir, 'prism'),
    tempDir: internalChildDir(dataDir, 'temp'),
    ensureWorkspace,
    attachSessionTo,
    detachSessionFromKind,
    detachSessionFromAllUserWorkspaces,
    isolateSessionToInternal,
    disposeDisposableSession,
    archiveAndTrimSessions,
    cachedWorkspaceId: (kind) => cachedIds.get(kind) || null,
    getKnownWorkspaceIds: () => {
      const ids = new Set(Array.from(cachedIds.values()).filter(Boolean))
      const reg = (() => {
        try {
          return workspaceRegistry()
        } catch {
          return null
        }
      })()
      const inspectList = (items) => {
        for (const item of Array.isArray(items) ? items : []) {
          if (!item || typeof item !== 'object') continue
          const itemPath = readWorkspacePath(item, reg)
          if (!itemPath || !isAnyInternalPath(itemPath, dataDir)) continue
          const id = String(item.id || item.workspaceId || '').trim()
          const altId = String(item.workspaceId || '').trim()
          if (id) ids.add(id)
          if (altId) ids.add(altId)
        }
      }
      try {
        if (reg && typeof reg.list === 'function') inspectList(reg.list())
      } catch {
        /* best-effort cold-start registry scan */
      }
      try {
        inspectList(workspaceViews())
      } catch {
        /* best-effort cold-start views scan */
      }
      return Array.from(ids)
    },
  }
}

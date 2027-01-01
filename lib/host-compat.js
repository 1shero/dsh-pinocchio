/**
 * Host service helpers for DeepSeek Harness 0.4.0+.
 *
 * Centralizes Host service adapters:
 * - Workspace main directory: `registry.environments.mainDirectory(ws.defaultEnvironmentId)`
 *   (for `WorkspaceEntity` from `workspaceRegistry`) with `WorkspaceView.path` pass-through
 * - Model catalog: `ctx.modelController.catalog()`
 * - Native desktop file open/reveal: `ctx.desktopFiles.open({ path, action }, signal)`
 * - Session summary origin normalization: preserves `'subagent' | 'side' | 'rewind'`
 * - Subagent `SessionAddress`: durable `{ kind: 'subagent', parentSessionId, childSessionId, mode }`
 * - Opt-in `debug-web-url` entry URL resolution: `remoteConnection.loginUrl()` ->
 *   `webserver/entry-url` emit -> bare origin
 */

/**
 * Resolve a dependency getter or plain object safely.
 * @param {unknown} dep
 * @returns {any}
 */
function resolveDep(dep) {
  if (typeof dep === 'function') {
    try {
      return dep()
    } catch {
      return null
    }
  }
  return dep || null
}

/**
 * Extract the primary directory path from a DSH 0.4.0+ `EnvironmentView` / `Environment`.
 * @param {object|null|undefined} env
 * @returns {string}
 */
export function extractEnvironmentMainDir(env) {
  if (!env || typeof env !== 'object' || !Array.isArray(env.resources)) return ''
  const first = env.resources[0]
  return first && typeof first.path === 'string' ? first.path : ''
}

/**
 * Resolve the main directory path of a DSH 0.4.0+ `WorkspaceEntity` (via
 * `registry.environments.mainDirectory(workspace.defaultEnvironmentId)`) or a
 * projected `WorkspaceView` (which carries `.path` on `workspace/follow` frames).
 * @param {object|null|undefined} workspace
 * @param {object|(() => object | null)|null} [registry]
 * @returns {string}
 */
export function readWorkspacePath(workspace, registry = null) {
  if (!workspace || typeof workspace !== 'object') return ''
  const reg = resolveDep(registry)
  const envId = workspace.defaultEnvironmentId
  if (envId && reg && reg.environments && typeof reg.environments.mainDirectory === 'function') {
    try {
      const dir = reg.environments.mainDirectory(envId)
      if (typeof dir === 'string' && dir) return dir
    } catch {
      /* Fall through to projected WorkspaceView.path when available. */
    }
  }
  return typeof workspace.path === 'string' ? workspace.path : ''
}

/**
 * Transactionally attach `sessionId` to `targetWorkspace` under DSH 0.4.0+'s
 * single-owner `WORKSPACE_SESSION_OWNED` invariant:
 * 1. No-op when `targetWorkspace` already accounts `sessionId`.
 * 2. Pre-detach from every other workspace that currently accounts `sessionId`.
 * 3. Attach to `targetWorkspace`.
 * 4. On attach failure, roll back by re-attaching to the detached previous owner(s)
 *    before rethrowing so the session is never stranded unattached.
 * @param {object|null|undefined} targetWorkspace
 * @param {string} sessionId
 * @param {object|(() => object | null)|null} [registry]
 * @returns {Promise<{ attached: boolean, alreadyAttached: boolean, movedFrom: string[] }>}
 */
export async function attachSessionExclusive(targetWorkspace, sessionId, registry = null) {
  const sid = String(sessionId || '').trim()
  if (!sid || !targetWorkspace || typeof targetWorkspace.attachSession !== 'function') {
    return { attached: false, alreadyAttached: false, movedFrom: [] }
  }
  const targetId = String(targetWorkspace.id || targetWorkspace.workspaceId || '').trim()
  if (Array.isArray(targetWorkspace.sessionIds) && targetWorkspace.sessionIds.includes(sid)) {
    return { attached: true, alreadyAttached: true, movedFrom: [] }
  }
  const reg = resolveDep(registry)
  const prevOwners = []
  const seenOwnerIds = new Set()
  const pushOwner = (ws) => {
    if (!ws || ws === targetWorkspace || prevOwners.includes(ws)) return
    const wid = String(ws.id || ws.workspaceId || '').trim()
    if (targetId && wid === targetId) return
    if (wid && seenOwnerIds.has(wid)) return
    if (wid) seenOwnerIds.add(wid)
    prevOwners.push(ws)
  }
  if (reg && typeof reg.resolveBySession === 'function') {
    try {
      pushOwner(reg.resolveBySession(sid))
    } catch {
      /* ignore */
    }
  }
  if (reg && typeof reg.list === 'function') {
    try {
      for (const item of reg.list() || []) {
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
    await targetWorkspace.attachSession(sid)
    return {
      attached: true,
      alreadyAttached: false,
      movedFrom: detachedOwners.map((o) => String(o.id || o.workspaceId || '')).filter(Boolean),
    }
  } catch (error) {
    for (const owner of detachedOwners) {
      if (typeof owner.attachSession === 'function') {
        await owner.attachSession(sid).catch(() => {})
      }
    }
    throw error
  }
}

/**
 * Preserve known DSH session origins (`'subagent' | 'side' | 'rewind'`),
 * normalizing absent or unrecognized values to `null`.
 * @param {unknown} origin
 * @returns {'subagent'|'side'|'rewind'|null}
 */
export function normalizeSessionOrigin(origin) {
  if (origin === 'subagent' || origin === 'side' || origin === 'rewind') return origin
  return null
}

/**
 * Read the Host model catalog from DSH 0.4.0+ `ctx.modelController.catalog()`.
 *
 * Returns `null` when `modelController` is not mounted. Throws if `catalog()`
 * rejects so callers can log/surface errors.
 * @param {{
 *   modelController?: object | (() => object | null),
 * }} [deps]
 * @returns {Promise<object|null>}
 */
export async function readHostModelCatalog({ modelController = null } = {}) {
  const mc = resolveDep(modelController)
  if (mc && typeof mc.catalog === 'function') {
    return mc.catalog()
  }
  return null
}

/**
 * Check whether the Host `modelController` service is currently mounted.
 * @param {{
 *   modelController?: object | (() => object | null),
 * }} [deps]
 * @returns {boolean}
 */
export function hasHostModelCatalog({ modelController = null } = {}) {
  const mc = resolveDep(modelController)
  return Boolean(mc && typeof mc.catalog === 'function')
}

/**
 * Open or reveal a filesystem path through DSH 0.4.0+
 * `ctx.desktopFiles.open({ path, action? }, signal)`.
 *
 * Returns `{ handled: false }` when `desktopFiles` is unavailable or fails,
 * so the caller can fall back to the platform shell opener.
 * @param {{
 *   desktopFiles?: object | (() => object | null),
 *   target: string,
 *   action?: 'open' | 'reveal',
 *   appendLog?: (record: object) => void,
 * }} options
 * @returns {Promise<{ handled: true, value: unknown } | { handled: false }>}
 */
export async function openPathViaHost({ desktopFiles = null, target, action = 'open', appendLog = null }) {
  const log = typeof appendLog === 'function' ? appendLog : () => {}
  const df = resolveDep(desktopFiles)
  if (df && typeof df.open === 'function') {
    try {
      const controller = new AbortController()
      const params = { path: target }
      if (action === 'reveal') params.action = 'reveal'
      const value = await df.open(params, controller.signal)
      log({ event: action === 'reveal' ? 'reveal-file' : 'open-file', path: target, via: 'desktopFiles' })
      return { handled: true, value }
    } catch (error) {
      log({
        event: action === 'reveal' ? 'reveal-file-fallback' : 'open-file-fallback',
        path: target,
        via: 'desktopFiles',
        message: String((error && error.message) || error),
      })
    }
  }
  return { handled: false }
}

/**
 * Resolve the entry URL for the opt-in `debug-web-url` development hook on
 * DSH 0.4.0+ (`remoteConnection.loginUrl()` -> `webserver/entry-url` emit -> bare origin).
 * @param {object} serviceCtx
 * @returns {{ url: string, source: string, hasToken: boolean }}
 */
export function resolveDebugWebUrl(serviceCtx) {
  const get = (name) => {
    if (!serviceCtx || typeof serviceCtx.get !== 'function') return null
    try {
      return serviceCtx.get(name)
    } catch {
      return null
    }
  }
  const webServer = (serviceCtx && serviceCtx.webServer) || get('webServer')
  const webApp = get('webApp')
  const advertised =
    webApp && typeof webApp.getAdvertisedUrl === 'function' ? String(webApp.getAdvertisedUrl() || '').trim() : ''
  const origin =
    advertised || (webServer && typeof webServer.getOrigin === 'function' ? String(webServer.getOrigin() || '') : '')

  const remoteConnection = get('remoteConnection')
  if (remoteConnection && typeof remoteConnection.loginUrl === 'function') {
    try {
      const loginUrl = String(remoteConnection.loginUrl() || '').trim()
      if (loginUrl) {
        return { url: loginUrl, source: 'remoteConnection.loginUrl', hasToken: loginUrl.includes('token=') }
      }
    } catch {
      /* Remote login URL unavailable in this profile (e.g. Desktop IPC auth). */
    }
  }

  if (webServer && origin && serviceCtx && typeof serviceCtx.emit === 'function') {
    try {
      const entries = []
      serviceCtx.emit(webServer, 'webserver/entry-url', origin, entries)
      const preferred =
        entries.find((e) => e && e.open === true && typeof e.url === 'string' && e.url.trim()) ||
        entries.find((e) => e && typeof e.url === 'string' && e.url.trim())
      if (preferred && preferred.url) {
        const url = String(preferred.url).trim()
        return { url, source: 'webserver/entry-url', hasToken: url.includes('token=') }
      }
    } catch {
      /* Entry URL listeners may not be mounted in this profile. */
    }
  }

  return { url: origin, source: 'origin', hasToken: origin.includes('token=') }
}

/**
 * Build a DSH 0.4.0+ `SessionAddress`.
 * Subagent sessions require their durable `{ kind: 'subagent', parentSessionId, childSessionId, mode }`
 * address instead of `{ kind: 'session', sessionId }`, otherwise `sessionController.events()` throws
 * `"subagent Sessions require their durable parent address"`.
 * @param {string|{ sessionId?: string, id?: string, origin?: unknown, parentSessionId?: string|null, isSubagent?: boolean }} input
 */
export function buildSessionAddress(input) {
  if (!input || typeof input !== 'object') {
    return { kind: 'session', sessionId: String(input || '') }
  }
  const sessionId = String(input.sessionId || input.id || '')
  const origin = normalizeSessionOrigin(input.origin)
  const parentSessionId = typeof input.parentSessionId === 'string' ? input.parentSessionId.trim() : ''
  const isSubagent = origin === 'subagent' || input.isSubagent === true
  if (isSubagent && parentSessionId && sessionId) {
    return {
      kind: 'subagent',
      parentSessionId,
      childSessionId: sessionId,
      mode: 'unknown',
    }
  }
  return { kind: 'session', sessionId }
}

/**
 * Apply a model selection strictly to one live Session (`agent.model.select`)
 * WITHOUT mutating the global profile default (`agentDefaultModel.saveSelection`
 * -> `cordis.patch.yml`).
 *
 * On DSH 0.4.0+, calling `sessionController.selectModel()` unconditionally saves
 * `agent-default-model` into the profile's `cordis.patch.yml`, which both hijacks
 * the user's default chat model and triggers DSH HMR's `watchConfig` (~2s later)
 * -> `reconcileProfile()`, risking a mid-run plugin dispose/reload that aborts
 * in-flight background Agent sessions (Phase, Prism, Toaster, Upstream, Sidechat).
 *
 * Resolution order:
 * 1. Live `Agent` from `agents.get(sessionId)` or `sessionController.resolveAgent(sessionId)`,
 *    validated via `llm.resolveCallConfig()` when available, then `agent.model.select()`.
 * 2. Fallback to `sessionController.selectModel()` only in minimal unit test mocks
 *    that do not expose `agent.model.select`.
 */
export async function selectSessionLocalModel({
  sessionId,
  provider,
  model,
  reasoningEffort = '',
  agents = null,
  sessionController = null,
  llm = null,
  signal = null,
} = {}) {
  const sid = String(sessionId || '').trim()
  const cleanProvider = String(provider || '').trim()
  const cleanModel = String(model || '').trim()
  const cleanEffort = String(reasoningEffort || '').trim()
  if (!sid || !cleanProvider || !cleanModel) {
    return { ok: false, via: 'noop', selected: null }
  }

  const selected = {
    provider: cleanProvider,
    model: cleanModel,
    ...(cleanEffort ? { reasoningEffort: cleanEffort } : {}),
  }

  const agentsApi = resolveDep(agents)
  const sc = resolveDep(sessionController)
  const llmApi = resolveDep(llm)

  let agent = null
  if (agentsApi && typeof agentsApi.get === 'function') {
    try {
      const live = agentsApi.get(sid)
      if (live) agent = live
    } catch {
      /* Fall through to sessionController.resolveAgent. */
    }
  }
  if (!agent && sc && typeof sc.resolveAgent === 'function') {
    const resolved = await Promise.resolve().then(() => sc.resolveAgent(sid))
    if (resolved && resolved.error) {
      throw resolved.error
    }
    if (resolved && resolved.agent) {
      agent = resolved.agent
    } else if (resolved && resolved.model && typeof resolved.model.select === 'function') {
      agent = resolved
    }
  }

  if (agent && agent.model && typeof agent.model.select === 'function') {
    if (llmApi && typeof llmApi.resolveCallConfig === 'function') {
      await Promise.resolve().then(() =>
        signal ? llmApi.resolveCallConfig(selected, signal) : llmApi.resolveCallConfig(selected),
      )
    }
    agent.model.select(selected)
    return { ok: true, via: 'agent.model.select', selected }
  }

  if (sc && typeof sc.selectModel === 'function') {
    const req = { sessionId: sid, provider: cleanProvider, model: cleanModel }
    if (cleanEffort) req.reasoningEffort = cleanEffort
    await Promise.resolve().then(() => (signal ? sc.selectModel(req, signal) : sc.selectModel(req)))
    return { ok: true, via: 'sessionController.selectModel', selected }
  }

  return { ok: false, via: 'unavailable', selected: null }
}

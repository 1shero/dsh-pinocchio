/**
 * Backward-compatible Host bridge across DeepSeek Harness 0.2.2-rc.5 and 0.3.0-rc.2.
 *
 * Centralizes the small set of Host service signatures that moved or changed:
 * - Model catalog: `ctx.modelController.catalog()` (0.3.0+) -> `ctx.sessionController.modelCatalog()` (0.2.2)
 * - Native desktop file open/reveal: `ctx.desktopFiles.open({ path, action }, signal)` (0.3.0+) ->
 *   `ctx.sessionController.openWorkspacePath({ sessionId, path, action }, signal)` (0.2.2)
 * - Session summary origin normalization: preserves `'subagent' | 'side' | 'rewind'`
 * - Opt-in `debug-web-url` entry URL resolution: `connection.authenticatedUrl` (0.2.2) ->
 *   `remoteConnection.loginUrl()` / `webserver/entry-url` emit (0.3.0+) -> bare origin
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
 * Read the Host model catalog across DSH 0.3.0+ (`ctx.modelController.catalog()`)
 * and DSH 0.2.2 (`ctx.sessionController.modelCatalog()`).
 *
 * Returns `null` when neither Host service exposes a catalog method. Throws if
 * the selected Host service method rejects so callers can log/surface errors.
 * @param {{
 *   modelController?: object | (() => object | null),
 *   sessionController?: object | (() => object | null),
 *   signal?: AbortSignal | null,
 * }} [deps]
 * @returns {Promise<object|null>}
 */
export async function readHostModelCatalog({ modelController = null, sessionController = null, signal = null } = {}) {
  const mc = resolveDep(modelController)
  if (mc && typeof mc.catalog === 'function') {
    return mc.catalog()
  }
  const sc = resolveDep(sessionController)
  if (sc && typeof sc.modelCatalog === 'function') {
    return signal ? sc.modelCatalog({}, signal) : sc.modelCatalog()
  }
  return null
}

/**
 * Check whether any Host model catalog service is currently mounted.
 * @param {{
 *   modelController?: object | (() => object | null),
 *   sessionController?: object | (() => object | null),
 * }} [deps]
 * @returns {boolean}
 */
export function hasHostModelCatalog({ modelController = null, sessionController = null } = {}) {
  const mc = resolveDep(modelController)
  if (mc && typeof mc.catalog === 'function') return true
  const sc = resolveDep(sessionController)
  return Boolean(sc && typeof sc.modelCatalog === 'function')
}

/**
 * Open or reveal a filesystem path through the Host's native desktop opener:
 * prefers DSH 0.3.0+ `ctx.desktopFiles.open({ path, action? }, signal)` (which
 * does not take `sessionId`), then falls back to DSH 0.2.2
 * `ctx.sessionController.openWorkspacePath({ sessionId?, path, action? }, signal)`.
 *
 * Returns `{ handled: false }` when neither Host service is available or both fail,
 * so the caller can fall back to the platform shell opener.
 * @param {{
 *   desktopFiles?: object | (() => object | null),
 *   sessionController?: object | (() => object | null),
 *   target: string,
 *   action?: 'open' | 'reveal',
 *   sessionId?: string,
 *   appendLog?: (record: object) => void,
 * }} options
 * @returns {Promise<{ handled: true, value: unknown } | { handled: false }>}
 */
export async function openPathViaHost({
  desktopFiles = null,
  sessionController = null,
  target,
  action = 'open',
  sessionId = '',
  appendLog = null,
}) {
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
  const sc = resolveDep(sessionController)
  if (sc && typeof sc.openWorkspacePath === 'function') {
    try {
      // The remote reads `signal.aborted`; omitting it throws.
      const controller = new AbortController()
      const params = { sessionId: sessionId || undefined, path: target }
      if (action === 'reveal') params.action = 'reveal'
      const value = await sc.openWorkspacePath(params, controller.signal)
      log({ event: action === 'reveal' ? 'reveal-file' : 'open-file', path: target, via: 'host' })
      return { handled: true, value }
    } catch (error) {
      log({
        event: action === 'reveal' ? 'reveal-file-fallback' : 'open-file-fallback',
        path: target,
        message: String((error && error.message) || error),
      })
    }
  }
  return { handled: false }
}

/**
 * Resolve the entry URL for the opt-in `debug-web-url` development hook across
 * DSH 0.2.2 (`connection.authenticatedUrl`) and DSH 0.3.0+
 * (`remoteConnection.loginUrl()` / `webserver/entry-url` synchronous query).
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

  const connection = get('connection')
  if (connection && typeof connection.authenticatedUrl === 'function' && origin) {
    const url = String(connection.authenticatedUrl(origin) || origin)
    return { url, source: 'connection.authenticatedUrl', hasToken: url.includes('token=') }
  }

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
 * Build a `SessionAddress` compatible with both DSH 0.2.2 and 0.3.0+.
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
 * On DSH 0.3.0+, calling `sessionController.selectModel()` unconditionally saves
 * `agent-default-model` into the profile's `cordis.patch.yml`, which both hijacks
 * the user's default chat model and triggers DSH HMR's `watchConfig` (~2s later)
 * -> `reconcileProfile()`, risking a mid-run plugin dispose/reload that aborts
 * in-flight background Agent sessions (Phase, Prism, Toaster, Upstream, Sidechat).
 *
 * Resolution order:
 * 1. Live `Agent` from `agents.get(sessionId)` or `sessionController.resolveAgent(sessionId)`,
 *    validated via `llm.resolveCallConfig()` when available, then `agent.model.select()`.
 * 2. Fallback to `sessionController.selectModel()` ONLY when the Host does not expose
 *    a session-local `agent.model.select` API (legacy DSH 0.2.2 or minimal unit mocks).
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

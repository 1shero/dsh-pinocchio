// The one place that talks to the host over HTTP.
import { scopedError } from './errors.js'

/**
 * @param {{endpoint: string, isDebugEnabled?: () => boolean}} options
 */
export function createBridge(options) {
  const endpoint = String(options && options.endpoint ? options.endpoint : '')
  let debug = null

  /** Attached after construction to avoid a debug/bridge construction cycle. */
  function attachDebug(recorder) {
    debug = recorder || null
  }

  function log(event, fields) {
    try {
      if (debug && typeof debug.log === 'function') debug.log(event, fields)
    } catch (error) {
      /* Logging must never break a request. */
    }
  }

  async function rpcRaw(action, payload) {
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, payload: payload === undefined ? null : payload }),
    })
    if (!response.ok) throw scopedError('bridge.rpcRaw', 'HTTP ' + response.status)
    const data = await response.json()
    if (!data || data.ok !== true) throw scopedError('bridge.rpcRaw', (data && data.error) || '未知错误')
    return data.value
  }

  async function rpc(action, payload) {
    const startedAt = Date.now()
    const quiet = action === 'debug' || action === 'report'
    if (!quiet) log('rpc-call', { action, payload: debug && debug.summarize ? debug.summarize(payload) : null })
    try {
      const value = await rpcRaw(action, payload)
      if (!quiet)
        log('rpc-ok', {
          action,
          ms: Date.now() - startedAt,
          result: debug && debug.summarize ? debug.summarize(value) : null,
        })
      return value
    } catch (error) {
      const message = String((error && error.message) || error)
      log('rpc-fail', { action, ms: Date.now() - startedAt, error: message })
      if (error && typeof error === 'object' && !error.scope) error.scope = 'bridge.rpc:' + action
      throw error
    }
  }

  /** Fire-and-forget breadcrumb into the host log; never affects the UI. */
  function trace(kind, extra) {
    try {
      rpc('report', Object.assign({ kind }, extra || {})).catch(() => {})
    } catch (error) {
      /* Reporting is best effort. */
    }
  }

  return { rpc, rpcRaw, trace, attachDebug }
}

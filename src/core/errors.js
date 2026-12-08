// Scoped errors and guards for the client modules.
//
// Purpose: when something fails, the message says which module failed; when a
// non-critical feature fails, the caller can degrade to a fallback instead of
// taking the whole panel down.

/** Error carrying the module that raised it. */
export class FmError extends Error {
  constructor(scope, message, options) {
    super('[' + scope + '] ' + message, options)
    this.name = 'FmError'
    this.scope = scope
  }
}

export function fmError(scope, message, cause) {
  return new FmError(scope, message === undefined ? 'failed' : String(message), cause ? { cause } : undefined)
}

/**
 * Attach a scope to an existing error without changing its message.
 * Use this on errors that are shown to the user verbatim (RPC failures): the UI
 * keeps the host text, while the console/stack still says which module failed.
 * @param {string} scope
 * @param {string} message
 * @param {unknown} [cause]
 */
export function scopedError(scope, message, cause) {
  const error = new Error(message === undefined ? 'failed' : String(message))
  error.scope = scope
  if (cause !== undefined) error.cause = cause
  return error
}

/**
 * Run `fn`, log the scoped error and return `fallback` instead of throwing.
 * @param {string} scope
 * @param {() => any} fn
 * @param {any} fallback
 * @param {(error: FmError) => void} [onError] optional sink (console/trace)
 */
export function guard(scope, fn, fallback, onError) {
  try {
    return fn()
  } catch (error) {
    const wrapped =
      error instanceof FmError ? error : fmError(scope, error && error.message ? error.message : String(error), error)
    try {
      if (typeof onError === 'function') onError(wrapped)
      else console.warn(wrapped.message)
    } catch (reportError) {
      /* Reporting must never mask the fallback. */
    }
    return fallback
  }
}

/**
 * Async variant of `guard`. Rejections degrade to `fallback` as well.
 * @param {string} scope
 * @param {() => Promise<any>} fn
 * @param {any} fallback
 * @param {(error: FmError) => void} [onError]
 */
export async function guardAsync(scope, fn, fallback, onError) {
  try {
    return await fn()
  } catch (error) {
    const wrapped =
      error instanceof FmError ? error : fmError(scope, error && error.message ? error.message : String(error), error)
    try {
      if (typeof onError === 'function') onError(wrapped)
      else console.warn(wrapped.message)
    } catch (reportError) {
      /* Reporting must never mask the fallback. */
    }
    return fallback
  }
}

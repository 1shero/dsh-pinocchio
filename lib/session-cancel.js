/**
 * Safe session cancellation wrapper for Host `sessionController.cancel(...)`.
 *
 * Real DSH Host `sessionController.cancel(...)` may return synchronous `undefined`
 * (or throw synchronously) instead of a Promise. Always wrap via `Promise.resolve`
 * inside `try/catch` so callers never hit `.catch is not a function` (pitfalls.md #53).
 *
 * Zero module-level mutable state.
 */

function makeTimeoutSignal(ms) {
  try {
    return AbortSignal.timeout(ms)
  } catch {
    const ac = new AbortController()
    setTimeout(() => ac.abort(), ms)
    return ac.signal
  }
}

export async function cancelSessionSafe(controller, sessionId, timeoutMs = 0) {
  const sid = String(sessionId || '').trim()
  if (!sid || !controller || typeof controller.cancel !== 'function') return
  try {
    const res =
      timeoutMs > 0
        ? controller.cancel({ sessionId: sid }, makeTimeoutSignal(timeoutMs))
        : controller.cancel({ sessionId: sid })
    await Promise.resolve(res)
  } catch {
    /* best effort */
  }
}

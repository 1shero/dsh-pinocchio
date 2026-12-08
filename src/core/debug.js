// Debug recorder: batches client events and ships them to the host log.
//
// The queue and the flush timer belong to this instance, not the module, so a
// remount starts clean and tests can create isolated recorders.
export function describeTarget(node) {
  if (!node || !node.tagName) return 'none'
  const cls =
    typeof node.className === 'string' && node.className
      ? '.' + node.className.split(/\s+/).filter(Boolean).join('.')
      : ''
  return node.tagName.toLowerCase() + cls
}

export function summarize(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return { count: value.length }
  if (Array.isArray(value.entries)) return { path: value.path || value.root, entries: value.entries.length }
  if (Array.isArray(value.done)) return { done: value.done.length, failed: value.failed ? value.failed.length : 0 }
  if (Array.isArray(value.frames))
    return {
      frames: value.frames.length,
      cursor: value.cursor,
      finished: Boolean(value.finished),
      reset: Boolean(value.reset),
    }
  return { keys: Object.keys(value).slice(0, 8) }
}

/**
 * @param {{isEnabled: () => boolean, send: (events: object[]) => Promise<unknown>}} options
 */
export function createDebugRecorder(options) {
  const settings = options || {}
  let queue = []
  let timer = 0
  let busy = false

  function flush() {
    timer = 0
    if (queue.length === 0 || busy) return
    const events = queue
    queue = []
    busy = true
    const settle = () => {
      busy = false
      if (queue.length > 0 && !timer) timer = setTimeout(flush, 500)
    }
    try {
      Promise.resolve(settings.send(events)).then(settle, settle)
    } catch (error) {
      settle()
    }
  }

  function log(event, fields) {
    try {
      if (typeof settings.isEnabled === 'function' && !settings.isEnabled()) return
      queue.push(Object.assign({ t: Date.now(), event }, fields || {}))
      if (queue.length > 400) queue = queue.slice(-200)
      if (!timer) timer = setTimeout(flush, 500)
    } catch (error) {
      /* Logging must never break the UI. */
    }
  }

  function dispose() {
    if (timer) {
      clearTimeout(timer)
      timer = 0
    }
    queue = []
    busy = false
  }

  return { log, flush, dispose, describeTarget, summarize }
}

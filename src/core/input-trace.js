// Input trace: pointer presses, shortcuts and dialog values, forwarded to the
// host's operation log so a UI failure can be attributed to the user's action.
//
// Pointer movement is deliberately not recorded — only press/release with
// coordinates. Text is captured only from the panel's own dialog, rename and
// composer fields, never from arbitrary page inputs.
import { describeTarget } from './debug.js'
import { guard } from './errors.js'

function uiTarget(node) {
  const base = describeTarget(node)
  const item = node && typeof node.closest === 'function' ? node.closest('.fm-item') : null
  const title = item ? String(item.getAttribute('title') || '') : ''
  return (base + (title ? '|' + title : '')).slice(0, 220)
}

/**
 * @param {{rpc: (action: string, payload: object) => Promise<unknown>, onError?: (error: Error) => void}} options
 */
export function createInputTrace(options) {
  const settings = options || {}
  let bound = false
  let events = []
  let timer = 0

  function flush() {
    if (timer) {
      clearTimeout(timer)
      timer = 0
    }
    if (events.length === 0) return
    const batch = events.splice(0, events.length)
    try {
      Promise.resolve(settings.rpc('clientEvents', { events: batch })).catch(() => {})
    } catch (error) {
      /* Tracing is best effort. */
    }
  }

  function record(event) {
    try {
      event.t = Date.now()
      events.push(event)
      if (events.length > 200) events.splice(0, events.length - 200)
      if (!timer) timer = setTimeout(flush, 400)
    } catch (error) {
      /* Tracing must never break interaction. */
    }
  }

  // Keep the handler references so the plugin can detach them on dispose. A page
  // that reloads the plugin bundle several times would otherwise accumulate one
  // set of document listeners per reload.
  const handlers = {
    down: (event) => {
      record({
        k: 'down',
        btn: event.button,
        x: Math.round(event.clientX),
        y: Math.round(event.clientY),
        target: uiTarget(event.target),
      })
    },
    up: (event) => {
      record({
        k: 'up',
        btn: event.button,
        x: Math.round(event.clientX),
        y: Math.round(event.clientY),
        target: uiTarget(event.target),
      })
      flush()
    },
    key: (event) => {
      const modifier = event.ctrlKey || event.metaKey || event.altKey
      const functional = ['F2', 'Delete', 'Escape', 'Enter', 'Tab', 'Backspace'].indexOf(event.key) >= 0
      if (!modifier && !functional) return
      const entry = {
        k: 'key',
        key: String(event.key).slice(0, 24),
        ctrl: Boolean(event.ctrlKey),
        alt: Boolean(event.altKey),
        meta: Boolean(event.metaKey),
        shift: Boolean(event.shiftKey),
        target: uiTarget(event.target),
      }
      if (event.key === 'Enter') {
        const node = event.target
        if (node && (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA')) {
          entry.value = String(node.value || '').slice(0, 200)
        }
      }
      record(entry)
    },
    click: (event) => {
      const button =
        event.target && typeof event.target.closest === 'function' ? event.target.closest('.fm-dialog-btn') : null
      if (!button) return
      const input = document.querySelector('.fm-dialog-input')
      record({
        k: 'dialog-confirm',
        label: String(button.textContent || '')
          .trim()
          .slice(0, 20),
        value: input ? String(input.value || '').slice(0, 200) : '',
        target: uiTarget(button),
      })
      flush()
    },
  }

  function unbind() {
    if (!bound) return
    bound = false
    document.removeEventListener('pointerdown', handlers.down, true)
    document.removeEventListener('pointerup', handlers.up, true)
    document.removeEventListener('keydown', handlers.key, true)
    document.removeEventListener('click', handlers.click, true)
    if (timer) {
      clearTimeout(timer)
      timer = 0
    }
  }

  function bind() {
    if (bound) return
    bound = true
    guard(
      'input-trace',
      () => {
        document.addEventListener('pointerdown', handlers.down, true)
        document.addEventListener('pointerup', handlers.up, true)
        document.addEventListener('keydown', handlers.key, true)
        document.addEventListener('click', handlers.click, true)
      },
      undefined,
      settings.onError,
    )
  }

  return { bind, unbind, flush }
}

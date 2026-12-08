// Clipboard/edit commands for focused text fields.
import { guard, guardAsync } from '../core/errors.js'

export function createTextCommands(deps) {
  const rpc = deps.rpc
  const setTip = deps.setTip

  function editableField(node) {
    if (!node || typeof node !== 'object') return null
    if (node.tagName === 'INPUT') {
      const type = String(node.type || 'text').toLowerCase()
      // Only text-ish inputs; checkboxes and buttons have no text editing.
      if (['text', 'search', 'url', 'email', 'password', 'tel', 'number'].indexOf(type) < 0) return null
      return node
    }
    if (node.tagName === 'TEXTAREA') return node
    if (node.isContentEditable) return node
    if (typeof node.getAttribute === 'function' && node.getAttribute('role') === 'textbox') return node
    return null
  }

  function textFieldOf(target, event) {
    const path = event && typeof event.composedPath === 'function' ? event.composedPath() : []
    for (const node of path) {
      const field = editableField(node)
      if (field) return field
    }
    const direct = editableField(target)
    if (direct) return direct
    if (!target || typeof target.closest !== 'function') return null
    let node = null
    try {
      node = target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')
    } catch (error) {
      return null
    }
    return editableField(node)
  }

  /** Insert text at the caret of an input/textarea/contenteditable. */
  function insertIntoTextField(node, text) {
    if (!node || !text) return false
    try {
      node.focus()
      if (document.execCommand('insertText', false, text)) return true
    } catch (error) {
      /* Fall through to the manual path. */
    }
    // Manual fallback for controlled inputs: go through the native setter so
    // React's onChange sees the change.
    const proto = node.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')
    const start = typeof node.selectionStart === 'number' ? node.selectionStart : String(node.value || '').length
    const end = typeof node.selectionEnd === 'number' ? node.selectionEnd : start
    const value = String(node.value || '')
    const next = value.slice(0, start) + text + value.slice(end)
    if (setter && setter.set) setter.set.call(node, next)
    else node.value = next
    node.selectionStart = start + text.length
    node.selectionEnd = start + text.length
    node.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }

  /**
   * Paste into a text field. The page cannot use execCommand('paste'), so read the
   * clipboard from the browser API and fall back to the host process.
   */
  async function pasteIntoTextField(node) {
    let text = ''
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        text = await navigator.clipboard.readText()
      }
    } catch (error) {
      text = ''
    }
    if (!text) {
      try {
        const value = await rpc('clipboardRead')
        text = (value && value.text) || ''
      } catch (error) {
        text = ''
      }
    }
    if (!text) {
      setTip('剪贴板为空或无法读取')
      return
    }
    if (!insertIntoTextField(node, text)) setTip('粘贴失败，请使用 Ctrl+V')
  }

  function runTextCommand(command) {
    try {
      const ok = document.execCommand(command)
      return Boolean(ok)
    } catch (error) {
      return false
    }
  }

  /** Clipboard/edit menu for a focused text field. */
  function textMenuItems(node) {
    const hasSelection = (() => {
      try {
        const start = node.selectionStart
        const end = node.selectionEnd
        return typeof start === 'number' && typeof end === 'number' ? end > start : false
      } catch (error) {
        return false
      }
    })()
    return [
      {
        label: '撤销',
        onClick: () => {
          runTextCommand('undo')
        },
      },
      {
        label: '重做',
        onClick: () => {
          runTextCommand('redo')
        },
      },
      { separator: true },
      {
        label: '剪切',
        onClick: () => {
          runTextCommand('cut')
        },
      },
      {
        label: '复制',
        onClick: () => {
          runTextCommand('copy')
        },
      },
      {
        label: '粘贴',
        onClick: () => {
          pasteIntoTextField(node).catch(() => {})
        },
      },
      {
        label: '删除',
        onClick: () => {
          runTextCommand('delete')
        },
      },
      { separator: true },
      {
        label: '全选',
        onClick: () => {
          runTextCommand('selectAll')
        },
      },
    ]
  }

  function registerMenuItems(registry, options) {
    if (!registry || typeof registry.registerMany !== 'function') return () => {}
    const copyTextFn = options && typeof options.copyText === 'function' ? options.copyText : null
    const tFn = options && typeof options.t === 'function' ? options.t : () => '复制'
    const onUpstreamTrace = options && typeof options.onUpstreamTrace === 'function' ? options.onUpstreamTrace : null
    const onUpstreamTracePrompt =
      options && typeof options.onUpstreamTracePrompt === 'function' ? options.onUpstreamTracePrompt : null
    return registry.registerMany([
      {
        id: 'text.undo',
        group: 'history',
        order: 10,
        targets: ['text-editable'],
        surfaces: '*',
        label: '撤销',
        execute: () => {
          runTextCommand('undo')
        },
      },
      {
        id: 'text.redo',
        group: 'history',
        order: 20,
        targets: ['text-editable'],
        surfaces: '*',
        label: '重做',
        execute: () => {
          runTextCommand('redo')
        },
      },
      {
        id: 'text.cut',
        group: 'clipboard',
        order: 10,
        targets: ['text-editable'],
        surfaces: '*',
        label: '剪切',
        execute: () => {
          runTextCommand('cut')
        },
      },
      {
        id: 'text.copy',
        group: 'clipboard',
        order: 20,
        targets: ['text-editable'],
        surfaces: '*',
        label: '复制',
        execute: () => {
          runTextCommand('copy')
        },
      },
      {
        id: 'text.paste',
        group: 'clipboard',
        order: 30,
        targets: ['text-editable'],
        surfaces: '*',
        label: '粘贴',
        execute: (ctx) => {
          pasteIntoTextField(ctx.target && ctx.target.node).catch(() => {})
        },
      },
      {
        id: 'text.delete',
        group: 'clipboard',
        order: 40,
        targets: ['text-editable'],
        surfaces: '*',
        label: '删除',
        execute: () => {
          runTextCommand('delete')
        },
      },
      {
        id: 'text.select-all',
        group: 'select',
        order: 10,
        targets: ['text-editable'],
        surfaces: '*',
        label: '全选',
        execute: () => {
          runTextCommand('selectAll')
        },
      },
      {
        id: 'selection.copy',
        group: 'clipboard',
        order: 10,
        targets: ['text-selection'],
        surfaces: '*',
        when: (ctx) => Boolean(ctx && ctx.target && ctx.target.text),
        label: () => tFn('copy'),
        execute: (ctx) => {
          const text = ctx && ctx.target && ctx.target.text ? String(ctx.target.text) : ''
          if (!text) return
          if (copyTextFn) copyTextFn(text)
          else runTextCommand('copy')
        },
      },
      {
        id: 'selection.upstream',
        group: 'ai',
        order: 10,
        targets: ['text-selection'],
        surfaces: '*',
        when: (ctx) =>
          Boolean(
            onUpstreamTrace &&
            ctx &&
            ctx.capabilities &&
            ctx.capabilities.upstream === true &&
            ctx.target &&
            ctx.target.text &&
            String(ctx.target.text).trim().length >= 2,
          ),
        label: '🌊 溯流',
        execute: (ctx) => {
          if (onUpstreamTrace) onUpstreamTrace(ctx)
        },
      },
      {
        id: 'selection.upstreamPrompt',
        group: 'ai',
        order: 20,
        targets: ['text-selection'],
        surfaces: '*',
        when: (ctx) =>
          Boolean(
            onUpstreamTracePrompt &&
            ctx &&
            ctx.capabilities &&
            ctx.capabilities.upstream === true &&
            ctx.target &&
            ctx.target.text &&
            String(ctx.target.text).trim().length >= 2,
          ),
        label: '💬 带问题溯流…',
        execute: (ctx) => {
          if (onUpstreamTracePrompt) onUpstreamTracePrompt(ctx)
        },
      },
    ])
  }

  return {
    textFieldOf: (...args) => guard('ui.text.field', () => textFieldOf(...args), null),
    insertIntoTextField: (...args) => guard('ui.text.insert', () => insertIntoTextField(...args), false),
    pasteIntoTextField: (...args) => guardAsync('ui.text.paste', () => pasteIntoTextField(...args), null),
    runTextCommand: (...args) => guard('ui.text.command', () => runTextCommand(...args), false),
    textMenuItems: (...args) => guard('ui.text.menu', () => textMenuItems(...args), []),
    registerMenuItems: (...args) =>
      guard(
        'ui.text.registerMenu',
        () => registerMenuItems(...args),
        () => {},
      ),
  }
}

// Unified context-menu registry and context resolver.
//
// All content and blank context menus across the desktop, windows, trash,
// workspace panel and workspace manager resolve through one declarative registry
// keyed by (Target × Surface × Capability × SelectionMode). Future M9.7 skill
// actions and M10 selection/context actions plug in via `register()` without
// changing any central switch/if chain.
//
// Zero module-level mutable state: every registry owns its own Map inside the
// factory instance.
import { guard } from '../core/errors.js'

/** Standard menu groups ordered from primary actions to metadata. */
export const MENU_GROUPS = Object.freeze({
  primary: 100,
  blankCreate: 110,
  ai: 200,
  blankEdit: 210,
  history: 300,
  blankView: 310,
  clipboard: 400,
  blankWorkbench: 410,
  create: 500,
  blankSystem: 510,
  locate: 600,
  mutate: 700,
  workbench: 750,
  system: 800,
  view: 900,
  danger: 950,
  select: 1000,
  meta: 1100,
})

export const READABLE_TEXT_SELECTOR =
  '.fm-ai, .fm-ai-panel, .fm-sidechat-float, .fm-preview, .fm-preview-body, .fm-wm-sup-wrap, .fm-wm-pv-session-card, .fm-wm-pv-pop-body, .fm-wm-pv-sub-wide-body, .fm-wm-card-ai, .fm-dialog-card, .prism-canvas, .fm-upstream-float, .fm-toaster-popover, .fm-toaster-notif-card, .fm-toaster-err-reason, .fm-toaster-float-win'

const EDITABLE_TEXT_SELECTOR = 'input, textarea, select, [contenteditable="true"], [role="textbox"]'

/**
 * Extract selected read-only text from a Selection object when it sits inside
 * an allowed readable surface (never inside an editable input/textarea).
 */
export function extractReadableSelectionText(selection, selector = READABLE_TEXT_SELECTOR) {
  try {
    if (!selection || selection.isCollapsed) return ''
    const text = String(selection.toString() || '')
    if (!text.trim()) return ''
    const nodes = [selection.anchorNode, selection.focusNode]
    let inReadable = false
    for (const node of nodes) {
      const element = node && node.nodeType === 1 ? node : node && node.parentElement ? node.parentElement : null
      if (!element || typeof element.closest !== 'function') continue
      if (element.closest(EDITABLE_TEXT_SELECTOR)) return ''
      if (element.closest(selector)) inReadable = true
    }
    return inReadable ? text : ''
  } catch (error) {
    return ''
  }
}

const IMAGE_TARGET_SELECTOR =
  'img[data-fm-context-image], .fm-preview-image, .fm-ai-img, .fm-ai-md-img, .fm-ai-lightbox-img'

function safeClosest(node, selector) {
  if (!node || !selector) return null
  let current = node
  if (current.nodeType === 3) current = current.parentNode
  if (!current || typeof current.closest !== 'function') return null
  try {
    return current.closest(selector)
  } catch (error) {
    return null
  }
}

function nodeContains(container, child) {
  if (!container || !child) return false
  if (container === child) return true
  const target = child.nodeType === 3 ? child.parentNode : child
  if (!target) return false
  if (typeof container.contains === 'function') {
    try {
      return container.contains(target)
    } catch (error) {
      return false
    }
  }
  return false
}

/** Derive host/plugin capability flags from `state.info` plus optional overrides. */
export function capabilitiesOf(info, overrides) {
  const source = info && typeof info === 'object' ? info : {}
  const base = {
    ai: source.ai !== false,
    preview: Boolean(source.preview),
    workspaceManager: Boolean(source.workspaceManager),
    cardSummary: source.ai !== false,
    supervisor: Boolean(source.workspaceManager),
    toaster: Boolean(source.toaster),
    prism: Boolean(source.prism),
    upstream: Boolean(source.upstream),
  }
  if (!overrides || typeof overrides !== 'object') return base
  return Object.assign(base, overrides)
}

/**
 * Inspect `window.getSelection()` and return the selected text only when the
 * right-click target actually intersects or sits inside the selection range
 * (preventing a stale selection in one panel from hijacking another panel).
 */
export function detectTextSelection(event, options) {
  if (options && typeof options.selectedText === 'string') {
    const raw = options.selectedText
    const explicit = raw.trim()
    return explicit ? { text: explicit, rawText: raw, node: (event && event.target) || null } : null
  }
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return null
  let sel = null
  try {
    sel = window.getSelection()
  } catch (error) {
    return null
  }
  if (!sel || sel.isCollapsed) return null
  const raw = String(sel.toString() || '')
  const text = raw.trim()
  if (!text) return null
  const target = event && event.target ? event.target : null
  if (!target) return { text, rawText: raw, node: null }

  // Verify the click target belongs to the selection (or the same readable block).
  let matched = false
  try {
    if (sel.rangeCount > 0 && typeof sel.getRangeAt === 'function') {
      const range = sel.getRangeAt(0)
      if (range) {
        if (typeof range.intersectsNode === 'function') {
          try {
            if (range.intersectsNode(target)) matched = true
          } catch (error) {
            /* ignore detached node */
          }
        }
        const ancestor =
          range.commonAncestorContainer && range.commonAncestorContainer.nodeType === 3
            ? range.commonAncestorContainer.parentNode
            : range.commonAncestorContainer
        if (!matched && ancestor && (nodeContains(ancestor, target) || nodeContains(target, ancestor))) {
          matched = true
        }
      }
    }
  } catch (error) {
    /* fall back to anchor/focus check */
  }
  if (!matched) {
    const anchorEl = sel.anchorNode && sel.anchorNode.nodeType === 3 ? sel.anchorNode.parentNode : sel.anchorNode
    const focusEl = sel.focusNode && sel.focusNode.nodeType === 3 ? sel.focusNode.parentNode : sel.focusNode
    if (
      (anchorEl && (nodeContains(anchorEl, target) || nodeContains(target, anchorEl))) ||
      (focusEl && (nodeContains(focusEl, target) || nodeContains(target, focusEl)))
    ) {
      matched = true
    } else if (anchorEl) {
      // Narrow same-block matching to per-message containers inside AI panels so
      // a stale text selection in Message #1 never hijacks right-clicking Message #8.
      const AI_MSG_SELECTOR = '.fm-ai-row, .fm-ai-bubble, .fm-ai-compact-bubble'
      const selMsg = safeClosest(anchorEl, AI_MSG_SELECTOR)
      const hitMsg = safeClosest(target, AI_MSG_SELECTOR)
      if (selMsg || hitMsg) {
        if (selMsg && hitMsg && selMsg === hitMsg) matched = true
      } else {
        const selBlock = safeClosest(anchorEl, READABLE_TEXT_SELECTOR)
        const hitBlock = safeClosest(target, READABLE_TEXT_SELECTOR)
        if (selBlock && hitBlock && selBlock === hitBlock) matched = true
      }
    }
  }
  if (!matched) return null
  return { text, rawText: raw, node: target }
}

/** Detect an image target under the right-click event (preview / AI / Markdown / lightbox). */
export function detectImageTarget(event, explicit) {
  if (explicit && typeof explicit === 'object' && (explicit.src || explicit.path)) {
    return Object.assign(
      {
        node: explicit.node || null,
        src: String(explicit.src || ''),
        alt: String(explicit.alt || ''),
        path: String(explicit.path || ''),
        name: String(explicit.name || explicit.alt || ''),
        sourceKind: String(explicit.sourceKind || ''),
      },
      explicit,
    )
  }
  const target = event && event.target ? event.target : null
  const img = safeClosest(target, IMAGE_TARGET_SELECTOR)
  if (!img) return null
  const getAttr = (key) => (typeof img.getAttribute === 'function' ? String(img.getAttribute(key) || '') : '')
  const src = String(img.currentSrc || img.src || getAttr('src') || '')
  const path = getAttr('data-fm-image-path')
  const alt = String(img.alt || getAttr('alt') || '')
  const name = getAttr('data-fm-image-name') || alt
  const sourceKind = getAttr('data-fm-image-kind')
  if (!src && !path) return null
  return { node: img, src, alt, path, name, sourceKind }
}

/** Infer the container Surface from the DOM ancestry when not explicitly supplied. */
export function detectSurfaceFromDom(event, state) {
  const target = event && event.target ? event.target : null
  const windows = state && Array.isArray(state.windows) ? state.windows : []
  if (safeClosest(target, '.fm-wm-col-left, .fm-wm-sup-wrap')) {
    return { kind: 'wm-supervisor', windowId: null, window: null, viewMode: '' }
  }
  if (safeClosest(target, '.fm-wm-col-right, .fm-wm-preview, .fm-wm-pv-popover')) {
    return { kind: 'wm-preview', windowId: null, window: null, viewMode: '' }
  }
  const wmCenter = safeClosest(target, '.fm-wm-col-center, .fm-wm-supervisor-wrap, .fm-wm')
  if (wmCenter) {
    const viewNode = safeClosest(target, '[data-fm-wm-mode], [data-fm-wm-view]')
    const viewMode =
      viewNode && typeof viewNode.getAttribute === 'function'
        ? String(viewNode.getAttribute('data-fm-wm-mode') || viewNode.getAttribute('data-fm-wm-view') || '')
        : ''
    return { kind: 'wm-center', windowId: null, window: null, viewMode }
  }
  if (safeClosest(target, '.fm-ws')) {
    return { kind: 'workspace-panel', windowId: null, window: null, viewMode: '' }
  }
  const sidechatFloat = safeClosest(target, '.fm-sidechat-float')
  if (sidechatFloat) {
    const getAttr = (key) =>
      typeof sidechatFloat.getAttribute === 'function' ? String(sidechatFloat.getAttribute(key) || '') : ''
    const parentWinId = getAttr('data-parent-win-id') || null
    const parentWin = parentWinId ? windows.find((item) => item && String(item.id) === parentWinId) || null : null
    return {
      kind: 'sidechat-float',
      windowId: parentWinId,
      window: parentWin,
      viewMode: '',
      sidechatSessionId: getAttr('data-sidechat-session-id') || '',
      parentWinId: parentWinId || '',
      parentSessionId: getAttr('data-parent-session-id') || '',
    }
  }
  const winNode = safeClosest(target, '.fm-win')
  if (winNode) {
    const winId =
      typeof winNode.getAttribute === 'function'
        ? String(winNode.getAttribute('data-win-id') || winNode.getAttribute('data-fm-win-id') || '')
        : ''
    const win = winId ? windows.find((item) => item && String(item.id) === winId) || null : null
    if (safeClosest(target, '.fm-trash-body') || (win && win.kind === 'trash')) {
      return { kind: 'trash-window', windowId: win ? win.id : winId || null, window: win, viewMode: '' }
    }
    if (safeClosest(target, '.fm-ai-panel, .fm-ai, .fm-tabs, .fm-cmd')) {
      return { kind: 'ai-panel', windowId: win ? win.id : winId || null, window: win, viewMode: '' }
    }
    if (safeClosest(target, '.fm-preview, .fm-preview-body, .fm-preview-head')) {
      return { kind: 'preview-panel', windowId: win ? win.id : winId || null, window: win, viewMode: '' }
    }
    if (safeClosest(target, '.fm-win-head')) {
      return { kind: 'window-titlebar', windowId: win ? win.id : winId || null, window: win, viewMode: '' }
    }
    if (safeClosest(target, '.fm-file-toolbar')) {
      return { kind: 'window-toolbar', windowId: win ? win.id : winId || null, window: win, viewMode: '' }
    }
    if (safeClosest(target, '.fm-breadcrumb-bar')) {
      return { kind: 'window-breadcrumb', windowId: win ? win.id : winId || null, window: win, viewMode: '' }
    }
    if (safeClosest(target, '.fm-sidebar, .fm-loc-pop')) {
      return { kind: 'window-sidebar', windowId: win ? win.id : winId || null, window: win, viewMode: '' }
    }
    if (safeClosest(target, '.fm-search-strip')) {
      return { kind: 'window-search', windowId: win ? win.id : winId || null, window: win, viewMode: '' }
    }
    if (safeClosest(target, '.fm-file-tabs')) {
      return { kind: 'window-tabs', windowId: win ? win.id : winId || null, window: win, viewMode: '' }
    }
    if (safeClosest(target, '.fm-split, .fm-win-grip')) {
      return { kind: 'window-chrome', windowId: win ? win.id : winId || null, window: win, viewMode: '' }
    }
    return {
      kind: 'files-panel',
      windowId: win ? win.id : winId || null,
      window: win,
      viewMode: (win && win.viewMode) || '',
    }
  }
  if (safeClosest(target, '.fm-topbar')) {
    return { kind: 'desktop-topbar', windowId: null, window: null, viewMode: '' }
  }
  if (safeClosest(target, '.fm-drives')) {
    return { kind: 'desktop-drives', windowId: null, window: null, viewMode: '' }
  }
  return { kind: 'desktop', windowId: null, window: null, viewMode: '' }
}

function normalizeMatchList(value) {
  if (value === '*' || value === undefined || value === null) return null
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value
  return []
}

function matchesList(list, value) {
  if (list === null) return true
  return list.indexOf(value) >= 0
}

function groupWeight(group) {
  if (typeof group === 'number' && Number.isFinite(group)) return group
  const key = String(group || 'mutate')
  return Object.prototype.hasOwnProperty.call(MENU_GROUPS, key) ? MENU_GROUPS[key] : 750
}

function resolveChildren(rawChildren, ctx) {
  const list = typeof rawChildren === 'function' ? rawChildren(ctx) : rawChildren
  if (!Array.isArray(list) || list.length === 0) return []
  const out = []
  for (let index = 0; index < list.length; index += 1) {
    const child = list[index]
    if (!child || typeof child !== 'object') continue
    if (child.separator) {
      out.push({ separator: true })
      continue
    }
    if (typeof child.when === 'function' && !child.when(ctx)) continue
    const label = typeof child.label === 'function' ? child.label(ctx) : child.label
    if (!label) continue
    const disabled = typeof child.disabled === 'function' ? Boolean(child.disabled(ctx)) : Boolean(child.disabled)
    const checked = typeof child.checked === 'function' ? child.checked(ctx) : child.checked
    const attrs = typeof child.attrs === 'function' ? child.attrs(ctx) : child.attrs
    const kbd = typeof child.kbd === 'function' ? child.kbd(ctx) : child.kbd
    out.push({
      id: child.id || 'sub-' + index,
      label: String(label),
      kbd: kbd ? String(kbd) : undefined,
      disabled,
      checked: typeof checked === 'boolean' ? checked : undefined,
      attrs: attrs && typeof attrs === 'object' ? attrs : undefined,
      onClick:
        typeof child.execute === 'function'
          ? () => child.execute(ctx)
          : typeof child.onClick === 'function'
            ? () => child.onClick(ctx)
            : undefined,
    })
  }
  return out
}

/**
 * Create a scoped context-menu registry instance.
 *
 * @param {{
 *   getState: () => object,
 *   patch: (next: object) => void,
 *   textFieldOf?: (target: unknown, event?: unknown) => unknown,
 *   onBeforeOpen?: (ctx: object) => void,
 * }} deps
 */
export function createContextMenuRegistry(deps) {
  const getState = typeof deps.getState === 'function' ? deps.getState : () => ({})
  const patch = typeof deps.patch === 'function' ? deps.patch : () => {}
  const textFieldOf = typeof deps.textFieldOf === 'function' ? deps.textFieldOf : null
  const onBeforeOpen = typeof deps.onBeforeOpen === 'function' ? deps.onBeforeOpen : null

  const entries = new Map()
  let nextSeq = 0

  function register(definition) {
    if (!definition || typeof definition !== 'object' || !definition.id) {
      throw new Error('context-menu.register: definition.id is required')
    }
    const id = String(definition.id)
    const record = Object.assign({}, definition, {
      id,
      group: definition.group || 'mutate',
      order: Number.isFinite(Number(definition.order)) ? Number(definition.order) : 50,
      targets: normalizeMatchList(definition.targets),
      surfaces: normalizeMatchList(definition.surfaces),
      capabilities: Array.isArray(definition.capabilities) ? definition.capabilities.slice() : [],
      selectionMode:
        definition.selectionMode === 'single' || definition.selectionMode === 'multi'
          ? definition.selectionMode
          : 'any',
      seq: (nextSeq += 1),
    })
    entries.set(id, record)
    return () => {
      if (entries.get(id) === record) entries.delete(id)
    }
  }

  function registerMany(definitions) {
    const cleanups = []
    for (const def of Array.isArray(definitions) ? definitions : []) {
      if (def) cleanups.push(register(def))
    }
    return () => {
      for (const unregister of cleanups) unregister()
    }
  }

  /**
   * Resolve the 5-tier Target precedence and Surface metadata from a live
   * DOM event plus optional explicit entity/surface hints.
   *
   * Priority (inner -> outer):
   *   1. text-editable
   *   2. text-selection
   *   3. image
   *   4. entity (file / folder / trash-entry / workspace / session / subagent)
   *   5. blank
   */
  function resolveContext(event, partial) {
    const state = getState() || {}
    const hint = partial && typeof partial === 'object' ? partial : {}
    const domSurface = detectSurfaceFromDom(event, state)
    const surface = Object.assign({}, domSurface, hint.surface && typeof hint.surface === 'object' ? hint.surface : {})
    if (surface.windowId && !surface.window && Array.isArray(state.windows)) {
      surface.window = state.windows.find((win) => win && String(win.id) === String(surface.windowId)) || null
    }
    const capabilities = capabilitiesOf(state.info, hint.capabilities)

    // Tier 1: editable text field (<input>, <textarea>, contenteditable, textbox)
    const explicitField = hint.target && hint.target.kind === 'text-editable' ? hint.target.node : null
    const field = explicitField || (textFieldOf && event ? textFieldOf(event.target, event) : null)
    if (field) {
      return {
        event,
        state,
        target: { kind: 'text-editable', node: field },
        surface,
        selection: { mode: 'single', count: 1, items: [] },
        capabilities,
        meta: hint.meta || null,
      }
    }

    // Tier 2: non-empty read-only text selection intersecting the click target
    const explicitText =
      hint.target && hint.target.kind === 'text-selection' && typeof hint.target.text === 'string'
        ? hint.target.text
        : undefined
    const selectedText = detectTextSelection(event, explicitText !== undefined ? { selectedText: explicitText } : null)
    if (selectedText && selectedText.text) {
      return {
        event,
        state,
        target: {
          kind: 'text-selection',
          node: selectedText.node,
          text: selectedText.text,
          rawText: typeof selectedText.rawText === 'string' ? selectedText.rawText : selectedText.text,
        },
        surface,
        selection: { mode: 'single', count: 1, items: [selectedText.text] },
        capabilities,
        meta: hint.meta || null,
      }
    }

    // Tier 3: image element (preview image / AI attachment / Markdown image / lightbox)
    const explicitImage = hint.target && hint.target.kind === 'image' ? hint.target.image || hint.target : null
    const image = detectImageTarget(event, explicitImage)
    if (image) {
      return {
        event,
        state,
        target: { kind: 'image', node: image.node || null, image },
        surface,
        selection: { mode: 'single', count: 1, items: [image] },
        capabilities,
        meta: hint.meta || null,
      }
    }

    // Tier 4 & 5: explicit entity or blank surface
    const target =
      hint.target && typeof hint.target === 'object' && hint.target.kind
        ? Object.assign({}, hint.target)
        : {
            kind: 'blank',
            node: (event && event.target) || null,
            directory:
              hint.directory ||
              (surface.window && surface.window.path) ||
              (surface.kind === 'desktop' && state.desktop && state.desktop.path) ||
              '',
          }
    const rawSelection = hint.selection && typeof hint.selection === 'object' ? hint.selection : null
    const items = rawSelection && Array.isArray(rawSelection.items) ? rawSelection.items.slice() : []
    const count =
      rawSelection && Number.isFinite(Number(rawSelection.count))
        ? Number(rawSelection.count)
        : Math.max(items.length, target.kind === 'blank' ? 0 : 1)
    const mode =
      rawSelection && (rawSelection.mode === 'multi' || rawSelection.mode === 'single')
        ? rawSelection.mode
        : count > 1
          ? 'multi'
          : 'single'

    return {
      event,
      state,
      target,
      surface,
      selection: { mode, count, items },
      capabilities,
      meta: hint.meta || null,
    }
  }

  /**
   * Resolve all registered items matching `ctx`, sorted by (group, order, seq),
   * with automatic separators inserted only between non-empty adjacent groups.
   */
  function resolve(ctx) {
    if (!ctx || !ctx.target || !ctx.surface) return []
    const targetKind = String(ctx.target.kind || '')
    // Read-only subagent sessions deliberately have no context menu.
    if (targetKind === 'subagent') return []
    const surfaceKind = String(ctx.surface.kind || '')
    const selectionMode = ctx.selection && ctx.selection.mode === 'multi' ? 'multi' : 'single'
    const caps = ctx.capabilities || capabilitiesOf(getState().info)

    const matched = []
    for (const def of entries.values()) {
      if (!matchesList(def.targets, targetKind)) continue
      if (!matchesList(def.surfaces, surfaceKind)) continue
      if (def.selectionMode === 'single' && selectionMode === 'multi') continue
      if (def.selectionMode === 'multi' && selectionMode !== 'multi') continue
      let capsOk = true
      for (const cap of def.capabilities) {
        if (!caps[cap]) {
          capsOk = false
          break
        }
      }
      if (!capsOk) continue
      if (typeof def.when === 'function') {
        let allowed = false
        try {
          allowed = Boolean(def.when(ctx))
        } catch (error) {
          allowed = false
        }
        if (!allowed) continue
      }
      const label = typeof def.label === 'function' ? def.label(ctx) : def.label
      if (!label) continue
      const hasChildrenDef = def.children !== undefined && def.children !== null
      const children = hasChildrenDef ? resolveChildren(def.children, ctx) : null
      if (hasChildrenDef && (!children || children.length === 0) && typeof def.execute !== 'function') {
        continue
      }
      const disabled = typeof def.disabled === 'function' ? Boolean(def.disabled(ctx)) : Boolean(def.disabled)
      const checked = typeof def.checked === 'function' ? def.checked(ctx) : def.checked
      const attrs = typeof def.attrs === 'function' ? def.attrs(ctx) : def.attrs
      const kbd = typeof def.kbd === 'function' ? def.kbd(ctx) : def.kbd
      matched.push({
        group: def.group,
        weight: groupWeight(def.group),
        order: def.order,
        seq: def.seq,
        item: {
          id: def.id,
          label: String(label),
          kbd: kbd ? String(kbd) : undefined,
          disabled,
          checked: typeof checked === 'boolean' ? checked : undefined,
          attrs: attrs && typeof attrs === 'object' ? attrs : undefined,
          children: children && children.length > 0 ? children : undefined,
          onClick: typeof def.execute === 'function' ? () => def.execute(ctx) : undefined,
        },
      })
    }

    matched.sort((left, right) => {
      if (left.weight !== right.weight) return left.weight - right.weight
      if (left.order !== right.order) return left.order - right.order
      return left.seq - right.seq
    })

    const out = []
    let previousGroup = null
    for (const entry of matched) {
      if (previousGroup !== null && entry.group !== previousGroup) {
        out.push({ separator: true })
      }
      out.push(entry.item)
      previousGroup = entry.group
    }
    return out
  }

  /**
   * Resolve context + items for a right-click event and publish to `store.menu`.
   * Closes any existing menu when no items match (e.g. blank AI/preview panel
   * or read-only subagent).
   */
  function openAt(event, partial) {
    const ctx = resolveContext(event, partial)
    if (onBeforeOpen) {
      try {
        onBeforeOpen(ctx)
      } catch (error) {
        /* listener isolation */
      }
    }
    const items = resolve(ctx)
    if (items.length === 0) {
      patch({ menu: null })
      return []
    }
    const x = Number(event && event.clientX) || 0
    const y = Number(event && event.clientY) || 0
    patch({
      menu: {
        x,
        y,
        items,
        targetKind: ctx.target.kind,
        surfaceKind: ctx.surface.kind,
        meta: ctx.meta || null,
      },
    })
    return items
  }

  function close() {
    patch({ menu: null })
  }

  function listIds() {
    return Array.from(entries.keys())
  }

  return {
    register: (...args) =>
      guard(
        'ui.contextMenu.register',
        () => register(...args),
        () => {},
      ),
    registerMany: (...args) =>
      guard(
        'ui.contextMenu.registerMany',
        () => registerMany(...args),
        () => {},
      ),
    resolveContext: (...args) => guard('ui.contextMenu.resolveContext', () => resolveContext(...args), null),
    resolve: (...args) => guard('ui.contextMenu.resolve', () => resolve(...args), []),
    openAt: (...args) => guard('ui.contextMenu.openAt', () => openAt(...args), []),
    close: () => guard('ui.contextMenu.close', close, undefined),
    listIds: () => guard('ui.contextMenu.listIds', listIds, []),
  }
}

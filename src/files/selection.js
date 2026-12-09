// Selection helpers shared by list items, marquee dragging and keyboard shortcuts.
//
// Each file surface (the desktop plus every open window) keeps its own
// independent selection and anchor so multiple windows showing the same folder
// never share selection highlights. `state.selection` and `state.anchor` mirror
// the currently focused surface for keyboard/clipboard/mutation commands.
import { fmError, guard } from '../core/errors.js'
import { isPathUnder, samePath as canonicalSamePath } from '../core/paths.js'

function defaultSamePath(left, right) {
  return canonicalSamePath(left, right)
}

function resolveSurfaceId(state, targetId) {
  if (typeof targetId === 'string' && targetId) return targetId
  return (state && state.focusId) || 'desktop'
}

function findWindow(state, id) {
  const list = Array.isArray(state && state.windows) ? state.windows : []
  return list.find((win) => win && win.id === id) || null
}

/** Read the selection array of one surface (`'desktop'`, window id, or `'wm-preview'`). */
export function surfaceSelection(state, targetId) {
  const current = state && typeof state === 'object' ? state : {}
  const sid = resolveSurfaceId(current, targetId)
  if (sid === 'wm-preview') return Array.isArray(current.selection) ? current.selection : []
  if (sid === 'desktop') {
    if (Array.isArray(current.desktopSelection)) return current.desktopSelection
    return !current.focusId || current.focusId === 'desktop'
      ? Array.isArray(current.selection)
        ? current.selection
        : []
      : []
  }
  const win = findWindow(current, sid)
  if (win) {
    if (Array.isArray(win.selection)) return win.selection
    return current.focusId === sid && Array.isArray(current.selection) ? current.selection : []
  }
  return Array.isArray(current.selection) ? current.selection : []
}

/** Read the shift-range anchor path of one surface. */
export function surfaceAnchor(state, targetId) {
  const current = state && typeof state === 'object' ? state : {}
  const sid = resolveSurfaceId(current, targetId)
  if (sid === 'wm-preview') return current.anchor || null
  if (sid === 'desktop') {
    if (Object.prototype.hasOwnProperty.call(current, 'desktopAnchor')) return current.desktopAnchor || null
    return !current.focusId || current.focusId === 'desktop' ? current.anchor || null : null
  }
  const win = findWindow(current, sid)
  if (win) {
    if (Object.prototype.hasOwnProperty.call(win, 'anchor')) return win.anchor || null
    return current.focusId === sid ? current.anchor || null : null
  }
  return current.anchor || null
}

function remapPathValue(item, oldPath, newPath, samePath) {
  if (!item || !oldPath || !newPath) return item
  if (samePath(item, oldPath)) return newPath
  if (isPathUnder(oldPath, item)) {
    const cleanFrom = String(oldPath).replace(/[\\/]+$/, '')
    const cleanTo = String(newPath).replace(/[\\/]+$/, '')
    const tail = String(item)
      .slice(cleanFrom.length)
      .replace(/^[\\/]+/, '')
    if (!tail) return cleanTo
    const sep = cleanTo.indexOf('\\') >= 0 ? '\\' : '/'
    return cleanTo + sep + tail
  }
  return item
}

function remapList(prevSel, prevAnchor, oldPath, newPath, samePath) {
  const list = Array.isArray(prevSel) ? prevSel : []
  const nextSel = []
  const seen = new Set()
  for (const item of list) {
    const mapped = remapPathValue(item, oldPath, newPath, samePath)
    const key = String(mapped || '')
      .replace(/\//g, '\\')
      .toLowerCase()
    if (!mapped || seen.has(key)) continue
    seen.add(key)
    nextSel.push(mapped)
  }
  const nextAnchor = prevAnchor ? remapPathValue(prevAnchor, oldPath, newPath, samePath) : null
  return { selection: nextSel, anchor: nextAnchor }
}

function pruneList(prevSel, prevAnchor, predicate, samePath) {
  const list = Array.isArray(prevSel) ? prevSel : []
  const nextSel = list.filter((item) => !predicate(item))
  const nextAnchor = prevAnchor && nextSel.some((item) => samePath(item, prevAnchor)) ? prevAnchor : nextSel[0] || null
  return { selection: nextSel, anchor: nextAnchor }
}

/** Build a store patch remapping `oldPath -> newPath` across every surface. */
export function remapSelectionInState(state, oldPath, newPath, samePath = defaultSamePath) {
  const current = state && typeof state === 'object' ? state : {}
  const focused = remapList(current.selection, current.anchor, oldPath, newPath, samePath)
  const update = { selection: focused.selection, anchor: focused.anchor }
  if (Array.isArray(current.desktopSelection)) {
    const desk = remapList(current.desktopSelection, current.desktopAnchor, oldPath, newPath, samePath)
    update.desktopSelection = desk.selection
    update.desktopAnchor = desk.anchor
  }
  if (
    Array.isArray(current.windows) &&
    current.windows.some(
      (win) =>
        win &&
        (Array.isArray(win.selection) ||
          (Array.isArray(win.tabs) && win.tabs.some((t) => t && Array.isArray(t.selection)))),
    )
  ) {
    update.windows = current.windows.map((win) => {
      if (!win) return win
      const next = Array.isArray(win.selection)
        ? remapList(win.selection, win.anchor, oldPath, newPath, samePath)
        : null
      const patched = Object.assign({}, win)
      if (next) {
        patched.selection = next.selection
        patched.anchor = next.anchor
      }
      if (Array.isArray(win.tabs)) {
        patched.tabs = win.tabs.map((tab) => {
          if (!tab) return tab
          const tabSel = Array.isArray(tab.selection)
            ? remapList(tab.selection, tab.anchor, oldPath, newPath, samePath)
            : null
          const mappedPreview = tab.previewPath
            ? remapPathValue(tab.previewPath, oldPath, newPath, samePath)
            : tab.previewPath
          if (!tabSel && mappedPreview === tab.previewPath) return tab
          return Object.assign(
            {},
            tab,
            tabSel ? { selection: tabSel.selection, anchor: tabSel.anchor } : {},
            mappedPreview !== tab.previewPath ? { previewPath: mappedPreview } : {},
          )
        })
      }
      return patched
    })
  }
  return update
}

/** Build a store patch pruning `removedPaths` from every surface. */
export function pruneSelectionInState(state, removedPaths, samePath = defaultSamePath) {
  const current = state && typeof state === 'object' ? state : {}
  const removed = Array.isArray(removedPaths) ? removedPaths : []
  const isRemoved = (item) => removed.some((target) => samePath(item, target) || isPathUnder(target, item))
  const focused = pruneList(current.selection, current.anchor, isRemoved, samePath)
  const update = { selection: focused.selection, anchor: focused.anchor }
  if (Array.isArray(current.desktopSelection)) {
    const desk = pruneList(current.desktopSelection, current.desktopAnchor, isRemoved, samePath)
    update.desktopSelection = desk.selection
    update.desktopAnchor = desk.anchor
  }
  if (
    Array.isArray(current.windows) &&
    current.windows.some(
      (win) =>
        win &&
        (Array.isArray(win.selection) ||
          (Array.isArray(win.tabs) && win.tabs.some((t) => t && Array.isArray(t.selection)))),
    )
  ) {
    update.windows = current.windows.map((win) => {
      if (!win) return win
      const next = Array.isArray(win.selection) ? pruneList(win.selection, win.anchor, isRemoved, samePath) : null
      const patched = Object.assign({}, win)
      if (next) {
        patched.selection = next.selection
        patched.anchor = next.anchor
      }
      if (patched.previewPath && isRemoved(patched.previewPath)) {
        patched.previewPath = ''
        patched.previewData = null
        patched.previewDiffData = null
      }
      if (Array.isArray(win.tabs)) {
        patched.tabs = win.tabs.map((tab) => {
          if (!tab) return tab
          const tabSel = Array.isArray(tab.selection) ? pruneList(tab.selection, tab.anchor, isRemoved, samePath) : null
          const nextPreviewPath = tab.previewPath && isRemoved(tab.previewPath) ? '' : tab.previewPath
          if (!tabSel && nextPreviewPath === tab.previewPath) return tab
          return Object.assign(
            {},
            tab,
            tabSel ? { selection: tabSel.selection, anchor: tabSel.anchor } : {},
            nextPreviewPath !== tab.previewPath ? { previewPath: nextPreviewPath } : {},
          )
        })
      }
      return patched
    })
  }
  return update
}

export function createSelectionService(deps) {
  if (typeof deps.patch !== 'function' || typeof deps.getState !== 'function') {
    throw fmError('files.selection', 'missing patch/getState dependency')
  }
  const patch = deps.patch
  const getState = deps.getState
  const patchWindow = deps.patchWindow
  const focusedWindow = deps.focusedWindow
  const focusedEntries = deps.focusedEntries
  const windowById = typeof deps.windowById === 'function' ? deps.windowById : null
  const loadPreview = deps.loadPreview

  function getSelection(targetId) {
    return surfaceSelection(getState(), targetId)
  }

  function getAnchor(targetId) {
    return surfaceAnchor(getState(), targetId)
  }

  function windowForSurface(targetId) {
    const sid = resolveSurfaceId(getState(), targetId)
    if (sid === 'desktop' || sid === 'wm-preview') return null
    if (windowById) {
      const win = windowById(sid)
      if (win && win.kind !== 'trash') return win
      return null
    }
    const focused = typeof focusedWindow === 'function' ? focusedWindow() : null
    return focused && focused.id === sid ? focused : null
  }

  function entriesForSurface(targetId) {
    const current = getState()
    const sid = resolveSurfaceId(current, targetId)
    if (sid === 'desktop')
      return current.desktop && Array.isArray(current.desktop.entries) ? current.desktop.entries : []
    const win = windowForSurface(sid)
    if (win) return Array.isArray(win.entries) ? win.entries : []
    return typeof focusedEntries === 'function' ? focusedEntries() : []
  }

  function setSelection(paths, anchor, targetId, extraPatch) {
    const current = getState()
    const sid = resolveSurfaceId(current, targetId)
    const nextSel = Array.isArray(paths) ? paths.slice() : []
    const nextAnchor = anchor === undefined ? getAnchor(sid) : anchor || null
    const nextFocus =
      extraPatch && typeof extraPatch.focusId === 'string' ? extraPatch.focusId : current.focusId || 'desktop'
    const update = Object.assign({}, extraPatch || {})
    if (sid === 'desktop') {
      update.desktopSelection = nextSel
      update.desktopAnchor = nextAnchor
    } else if (sid !== 'wm-preview') {
      const windows = Array.isArray(current.windows) ? current.windows : []
      if (windows.some((win) => win && win.id === sid)) {
        update.windows = windows.map((win) =>
          win && win.id === sid ? Object.assign({}, win, { selection: nextSel, anchor: nextAnchor }) : win,
        )
      }
    }
    if (nextFocus === sid || sid === 'wm-preview') {
      update.selection = nextSel
      update.anchor = nextAnchor
    }
    patch(update)
  }

  function focusSurface(targetId, extraPatch) {
    const current = getState()
    const sid = resolveSurfaceId(current, targetId)
    const update = Object.assign({}, extraPatch || {}, {
      focusId: sid,
      selection: surfaceSelection(current, sid).slice(),
      anchor: surfaceAnchor(current, sid),
    })
    patch(update)
  }

  function findEntryInWindow(win, targetPath) {
    if (!win || !targetPath) return null
    const lists = [win.entries, win.searchResults]
    for (const list of lists) {
      if (!Array.isArray(list)) continue
      const match = list.find((item) => item && defaultSamePath(item.path, targetPath))
      if (match) return match
    }
    const cache = getState() && getState().dirEntriesCache
    if (cache && typeof cache === 'object') {
      for (const dirList of Object.values(cache)) {
        if (!Array.isArray(dirList)) continue
        const match = dirList.find((item) => item && defaultSamePath(item.path, targetPath))
        if (match) return match
      }
    }
    return null
  }

  function selectOnly(path, targetId) {
    const sid = resolveSurfaceId(getState(), targetId)
    setSelection([path], path, sid)
    // Selecting any file or folder immediately refreshes the open preview panel
    // (files render content; folders render the rich Folder Summary card).
    const win = windowForSurface(sid)
    if (win && win.previewOn) {
      const entry = findEntryInWindow(win, path)
      if (!entry) return
      loadPreview(win.id, entry, { allowDirSummary: true }).catch(() => {})
    }
  }

  function ensureSelected(path, targetId) {
    const sid = resolveSurfaceId(getState(), targetId)
    if (!getSelection(sid).some((p) => defaultSamePath(p, path))) selectOnly(path, sid)
  }

  function clearSelection(targetId) {
    const sid = resolveSurfaceId(getState(), targetId)
    setSelection([], null, sid)
  }

  /** Keep the preview panel in step with the surface's selection, including multi-select. */
  function refreshPreviewForSelection(targetId) {
    const sid = resolveSurfaceId(getState(), targetId)
    const win = windowForSurface(sid)
    if (!win || !win.previewOn) return
    const selected = getSelection(sid)
    const hasExistingPreview = Boolean(win.previewPath || win.previewData || win.previewDiffData)
    if (selected.length === 0) {
      if (hasExistingPreview) return
      patchWindow(win.id, {
        previewPath: '',
        previewData: null,
        previewLoading: false,
        previewError: '',
      })
      return
    }
    if (selected.length > 1) {
      let fileCount = 0
      let dirCount = 0
      let totalBytes = 0
      for (const p of selected) {
        const match = findEntryInWindow(win, p)
        if (match && match.dir) dirCount += 1
        else {
          fileCount += 1
          totalBytes += Number(match && match.size) || 0
        }
      }
      patchWindow(win.id, {
        previewPath: '',
        previewData: { kind: 'multi', count: selected.length, fileCount, dirCount, totalBytes },
        previewLoading: false,
        previewError: '',
      })
      return
    }
    const entry = findEntryInWindow(win, selected[0])
    if (!entry) return
    loadPreview(win.id, entry, { allowDirSummary: true }).catch(() => {})
  }

  function toggleSelected(path, targetId) {
    const sid = resolveSurfaceId(getState(), targetId)
    const current = getSelection(sid)
    const has = current.some((item) => defaultSamePath(item, path))
    setSelection(has ? current.filter((item) => !defaultSamePath(item, path)) : current.concat([path]), path, sid)
    refreshPreviewForSelection(sid)
  }

  function selectRangeTo(path, ordered, targetId) {
    const sid = resolveSurfaceId(getState(), targetId)
    const anchor = getAnchor(sid)
    const from = ordered.findIndex((entry) => entry && defaultSamePath(entry.path, anchor))
    const to = ordered.findIndex((entry) => entry && defaultSamePath(entry.path, path))
    if (from < 0 || to < 0) return selectOnly(path, sid)
    const low = Math.min(from, to)
    const high = Math.max(from, to)
    setSelection(
      ordered.slice(low, high + 1).map((entry) => entry.path),
      undefined,
      sid,
    )
    refreshPreviewForSelection(sid)
  }

  function selectAllFocused(targetId) {
    const sid = resolveSurfaceId(getState(), targetId)
    const entries = entriesForSurface(sid)
    setSelection(
      entries.map((entry) => entry.path),
      entries.length ? entries[0].path : null,
      sid,
    )
    refreshPreviewForSelection(sid)
  }

  // Event handlers call these directly: degrade instead of throwing into React.
  const safe =
    (name, fn) =>
    (...args) =>
      guard('files.selection.' + name, () => fn(...args), undefined)
  return {
    getSelection: (targetId) => guard('files.selection.get', () => getSelection(targetId), []),
    getAnchor: (targetId) => guard('files.selection.getAnchor', () => getAnchor(targetId), null),
    setSelection: safe('setSelection', setSelection),
    focusSurface: safe('focusSurface', focusSurface),
    selectOnly: safe('selectOnly', selectOnly),
    ensureSelected: safe('ensureSelected', ensureSelected),
    clearSelection: safe('clearSelection', clearSelection),
    refreshPreviewForSelection: safe('refreshPreview', refreshPreviewForSelection),
    toggleSelected: safe('toggleSelected', toggleSelected),
    selectRangeTo: safe('selectRangeTo', selectRangeTo),
    selectAllFocused: safe('selectAllFocused', selectAllFocused),
  }
}

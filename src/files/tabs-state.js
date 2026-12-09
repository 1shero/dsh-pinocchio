/**
 * Pure Layer-2 file-panel multi-tab state model.
 *
 * Each Finder window owns `tabs: FileTab[]` and `activeTabId: string`.
 * Top-level window fields (`path`, `title`, `entries`, `history`, `historyIndex`,
 * `viewMode`, `sortKey`, `sortDir`, `dirsFirst`, `selection`, `anchor`,
 * `expandedDirs`, `columnTrail`, `columnWidths`, `previewPath`, etc.) always
 * mirror the active tab so existing window consumers keep working seamlessly.
 *
 * Supports:
 *   - opening, closing, switching, and reordering tabs inside a window;
 *   - tearing a tab off into a new independent window;
 *   - merging tabs between windows in ALL directions (1->1, 1->N, N->1, N->N);
 *   - serializing lightweight tab metadata for `desktop-cache.js` (lazy-load on cold boot).
 */
import { baseName } from '../core/paths.js'

const MAX_TAB_HISTORY = 200

function safeViewMode(value) {
  return value === 'list' || value === 'column' ? value : 'grid'
}

function defaultTabTitle(path, kind) {
  if (kind === 'trash') return '回收站'
  return baseName(path) || String(path || '文件')
}

function trimTabHistory(rawHistory, rawIndex) {
  const clean = Array.isArray(rawHistory) ? rawHistory.filter((x) => typeof x === 'string' && x.length > 0) : []
  const drop = clean.length > MAX_TAB_HISTORY ? clean.length - MAX_TAB_HISTORY : 0
  const history = drop > 0 ? clean.slice(-MAX_TAB_HISTORY) : clean
  const parsedIdx = Number(rawIndex)
  const historyIndex =
    history.length === 0
      ? 0
      : Number.isFinite(parsedIdx)
        ? Math.max(0, Math.min(history.length - 1, Math.round(parsedIdx) - drop))
        : Math.max(0, history.length - 1)
  return { history, historyIndex }
}

export function createFileTab(input = {}) {
  const kind = input.kind === 'trash' ? 'trash' : 'folder'
  const p = String(input.path || '')
  const trimmed =
    Array.isArray(input.history) && input.history.length > 0
      ? trimTabHistory(input.history, input.historyIndex)
      : p
        ? { history: [p], historyIndex: 0 }
        : { history: [], historyIndex: 0 }
  return {
    id: String(input.id || 'ftab-' + Math.random().toString(36).slice(2, 10)),
    kind,
    path: p,
    title: String(input.title || defaultTabTitle(p, kind)),
    parent: input.parent || null,
    entries: Array.isArray(input.entries) ? input.entries : null,
    error: input.error || null,
    history: trimmed.history,
    historyIndex: trimmed.historyIndex,
    viewMode: safeViewMode(input.viewMode),
    sortKey: String(input.sortKey || 'name'),
    sortDir: input.sortDir === 'desc' ? 'desc' : 'asc',
    dirsFirst: input.dirsFirst !== false,
    dirsFirstPinned: input.dirsFirstPinned === true,
    selection: Array.isArray(input.selection) ? input.selection.slice() : [],
    anchor: input.anchor || null,
    expandedDirs: Array.isArray(input.expandedDirs) ? input.expandedDirs.slice() : [],
    columnTrail: Array.isArray(input.columnTrail) ? input.columnTrail.slice() : [],
    columnWidths:
      input.columnWidths && typeof input.columnWidths === 'object' ? Object.assign({}, input.columnWidths) : {},
    previewPath: String(input.previewPath || ''),
    scrollTop: Number(input.scrollTop) || 0,
    loaded: Array.isArray(input.entries),
  }
}

/** Ensure `win` has a normalized `tabs` array and valid `activeTabId`. */
export function ensureWindowTabs(win) {
  if (!win || typeof win !== 'object') return win
  let tabs = Array.isArray(win.tabs) && win.tabs.length > 0 ? win.tabs.map((t) => createFileTab(t)) : null
  if (!tabs) {
    tabs = [
      createFileTab({
        id: 'ftab-' + String(win.id || 'root') + '-0',
        kind: win.kind,
        path: win.path,
        title: win.title,
        parent: win.parent,
        entries: win.entries,
        error: win.error,
        history: win.history,
        historyIndex: win.historyIndex,
        viewMode: win.viewMode,
        sortKey: win.sortKey,
        sortDir: win.sortDir,
        dirsFirst: win.dirsFirst,
        dirsFirstPinned: win.dirsFirstPinned,
        selection: win.selection,
        anchor: win.anchor,
        expandedDirs: win.expandedDirs,
        columnTrail: win.columnTrail,
        columnWidths: win.columnWidths,
        previewPath: win.previewPath,
      }),
    ]
  }
  const hasActive = tabs.some((t) => t.id === win.activeTabId)
  const activeTabId = hasActive ? win.activeTabId : tabs[0].id
  return Object.assign({}, win, { tabs, activeTabId })
}

/** Copy top-level mutable window view fields back into its active tab snapshot. */
export function syncActiveTabFromWindow(win) {
  const ensured = ensureWindowTabs(win)
  const nextTabs = ensured.tabs.map((tab) => {
    if (tab.id !== ensured.activeTabId) return tab
    const trimmed = trimTabHistory(ensured.history, ensured.historyIndex)
    return Object.assign({}, tab, {
      kind: ensured.kind === 'trash' ? 'trash' : 'folder',
      path: String(ensured.path || ''),
      title: String(ensured.title || defaultTabTitle(ensured.path, ensured.kind)),
      parent: ensured.parent || null,
      entries: Array.isArray(ensured.entries) ? ensured.entries : null,
      error: ensured.error || null,
      history: trimmed.history,
      historyIndex: trimmed.historyIndex,
      viewMode: safeViewMode(ensured.viewMode),
      sortKey: String(ensured.sortKey || 'name'),
      sortDir: ensured.sortDir === 'desc' ? 'desc' : 'asc',
      dirsFirst: ensured.dirsFirst !== false,
      dirsFirstPinned: ensured.dirsFirstPinned === true,
      selection: Array.isArray(ensured.selection) ? ensured.selection.slice() : [],
      anchor: ensured.anchor || null,
      expandedDirs: Array.isArray(ensured.expandedDirs) ? ensured.expandedDirs.slice() : [],
      columnTrail: Array.isArray(ensured.columnTrail) ? ensured.columnTrail.slice() : [],
      columnWidths:
        ensured.columnWidths && typeof ensured.columnWidths === 'object' ? Object.assign({}, ensured.columnWidths) : {},
      previewPath: String(ensured.previewPath || ''),
      loaded: Array.isArray(ensured.entries),
    })
  })
  return Object.assign({}, ensured, { tabs: nextTabs })
}

/** Project the active tab's fields onto the top-level window record. */
export function projectActiveTabToWindow(win) {
  const ensured = ensureWindowTabs(win)
  const active = ensured.tabs.find((t) => t.id === ensured.activeTabId) || ensured.tabs[0]
  return Object.assign({}, ensured, {
    kind: active.kind,
    path: active.path,
    title: active.title,
    parent: active.parent || null,
    entries: active.entries,
    error: active.error,
    history: active.history.slice(),
    historyIndex: active.historyIndex,
    viewMode: active.viewMode,
    sortKey: active.sortKey,
    sortDir: active.sortDir,
    dirsFirst: active.dirsFirst,
    dirsFirstPinned: active.dirsFirstPinned,
    selection: active.selection.slice(),
    anchor: active.anchor,
    expandedDirs: active.expandedDirs.slice(),
    columnTrail: active.columnTrail.slice(),
    columnWidths: Object.assign({}, active.columnWidths),
    previewPath: active.previewPath,
    editingPath: false,
    searchQuery: '',
    searchRecursive: false,
    searchType: 'all',
    searchResults: null,
    searchLoading: false,
    prismOpen: false,
    previewData: null,
    previewDiffData: null,
    previewError: '',
    previewPdfUrl: '',
    previewLoading: false,
  })
}

export function openFileTab(win, options = {}) {
  const synced = syncActiveTabFromWindow(win)
  const active = synced.tabs.find((t) => t.id === synced.activeTabId) || synced.tabs[0]
  const tab = createFileTab({
    id: options.id,
    kind: options.kind || 'folder',
    path: options.path !== undefined ? options.path : active ? active.path : '',
    title: options.title,
    entries: Array.isArray(options.entries) ? options.entries : null,
    viewMode: options.viewMode || (active ? active.viewMode : 'grid'),
    sortKey: options.sortKey || (active ? active.sortKey : 'name'),
    sortDir: options.sortDir || (active ? active.sortDir : 'asc'),
    dirsFirst: options.dirsFirst !== undefined ? options.dirsFirst : active ? active.dirsFirst : true,
    dirsFirstPinned: active ? active.dirsFirstPinned : false,
    columnWidths: active ? active.columnWidths : {},
  })
  const insertAt =
    typeof options.insertIndex === 'number'
      ? Math.max(0, Math.min(synced.tabs.length, options.insertIndex))
      : synced.tabs.length
  const nextTabs = synced.tabs.slice()
  nextTabs.splice(insertAt, 0, tab)
  const activate = options.activate !== false
  const updated = Object.assign({}, synced, {
    tabs: nextTabs,
    activeTabId: activate ? tab.id : synced.activeTabId,
  })
  return {
    win: activate ? projectActiveTabToWindow(updated) : updated,
    tab,
  }
}

export function switchFileTab(win, tabId) {
  const synced = syncActiveTabFromWindow(win)
  const target = synced.tabs.find((t) => t.id === tabId)
  if (!target) return { win: synced, tab: null, changed: false }
  if (synced.activeTabId === target.id) return { win: synced, tab: target, changed: false }
  const nextWin = projectActiveTabToWindow(Object.assign({}, synced, { activeTabId: target.id }))
  return { win: nextWin, tab: target, changed: true }
}

export function closeFileTab(win, tabId) {
  const synced = syncActiveTabFromWindow(win)
  const idx = synced.tabs.findIndex((t) => t.id === tabId)
  if (idx < 0) return { win: synced, closedWindow: false, changed: false }
  if (synced.tabs.length <= 1) {
    return { win: synced, closedWindow: true, changed: true }
  }
  const nextTabs = synced.tabs.slice()
  nextTabs.splice(idx, 1)
  let nextActiveId = synced.activeTabId
  if (synced.activeTabId === tabId) {
    const nextIdx = Math.min(idx, nextTabs.length - 1)
    nextActiveId = nextTabs[nextIdx].id
  }
  const nextWin = projectActiveTabToWindow(Object.assign({}, synced, { tabs: nextTabs, activeTabId: nextActiveId }))
  return { win: nextWin, closedWindow: false, changed: true }
}

/** Close every file tab except `keepTabId` and focus the kept tab. */
export function closeOtherFileTabs(win, keepTabId) {
  const synced = syncActiveTabFromWindow(win)
  const keep = synced.tabs.find((t) => t.id === keepTabId)
  if (!keep || synced.tabs.length <= 1) return { win: synced, changed: false }
  const nextWin = projectActiveTabToWindow(Object.assign({}, synced, { tabs: [keep], activeTabId: keep.id }))
  return { win: nextWin, changed: true }
}

export function reorderFileTabs(win, tabId, toIndex) {
  const synced = syncActiveTabFromWindow(win)
  const fromIdx = synced.tabs.findIndex((t) => t.id === tabId)
  if (fromIdx < 0) return synced
  const clamped = Math.max(0, Math.min(synced.tabs.length - 1, Math.round(Number(toIndex) || 0)))
  if (fromIdx === clamped) return synced
  const nextTabs = synced.tabs.slice()
  const [moved] = nextTabs.splice(fromIdx, 1)
  nextTabs.splice(clamped, 0, moved)
  return Object.assign({}, synced, { tabs: nextTabs })
}

/**
 * Move one tab from `fromWinId` into `toWinId`.
 * Seamlessly supports ALL 4 cross-window directions:
 *   1 -> 1 (source window closes; target becomes 2-tab window)
 *   1 -> N (source window closes; target grows to N+1)
 *   N -> 1 (source keeps N-1; target becomes 2-tab window and reveals tab bar!)
 *   N -> N (source keeps N-1; target grows to N+1)
 */
export function moveFileTabBetweenWindows(windows, { fromWinId, tabId, toWinId, toIndex, activate = true }) {
  const list = Array.isArray(windows) ? windows : []
  if (!fromWinId || !toWinId || fromWinId === toWinId) {
    return { windows: list, moved: false, closedSourceWinId: null }
  }
  const srcRaw = list.find((w) => w && w.id === fromWinId)
  const dstRaw = list.find((w) => w && w.id === toWinId)
  if (!srcRaw || !dstRaw || srcRaw.kind === 'trash' || dstRaw.kind === 'trash') {
    return { windows: list, moved: false, closedSourceWinId: null }
  }

  const srcWin = syncActiveTabFromWindow(srcRaw)
  const dstWin = syncActiveTabFromWindow(dstRaw)
  const targetTabId = tabId || srcWin.activeTabId
  const srcIdx = srcWin.tabs.findIndex((t) => t.id === targetTabId)
  if (srcIdx < 0) return { windows: list, moved: false, closedSourceWinId: null }

  const movingTab = srcWin.tabs[srcIdx]
  const sourceCloses = srcWin.tabs.length <= 1

  const nextDstTabs = dstWin.tabs.slice()
  const insertIdx =
    typeof toIndex === 'number' && Number.isFinite(toIndex)
      ? Math.max(0, Math.min(nextDstTabs.length, Math.round(toIndex)))
      : nextDstTabs.length
  // Avoid colliding tab IDs across windows.
  const idTaken = nextDstTabs.some((t) => t.id === movingTab.id)
  const landedTab = idTaken
    ? Object.assign({}, movingTab, { id: 'ftab-' + Math.random().toString(36).slice(2, 10) })
    : movingTab
  nextDstTabs.splice(insertIdx, 0, landedTab)

  const updatedDst = projectActiveTabToWindow(
    Object.assign({}, dstWin, {
      tabs: nextDstTabs,
      activeTabId: activate ? landedTab.id : dstWin.activeTabId,
    }),
  )

  let updatedSrc = null
  if (!sourceCloses) {
    const remaining = srcWin.tabs.slice()
    remaining.splice(srcIdx, 1)
    const nextSrcActive =
      srcWin.activeTabId === targetTabId ? remaining[Math.min(srcIdx, remaining.length - 1)].id : srcWin.activeTabId
    updatedSrc = projectActiveTabToWindow(Object.assign({}, srcWin, { tabs: remaining, activeTabId: nextSrcActive }))
  }

  const nextWindows = []
  for (const w of list) {
    if (!w) continue
    if (w.id === fromWinId) {
      if (!sourceCloses && updatedSrc) nextWindows.push(updatedSrc)
      continue
    }
    if (w.id === toWinId) {
      nextWindows.push(updatedDst)
      continue
    }
    nextWindows.push(w)
  }

  return {
    windows: nextWindows,
    moved: true,
    closedSourceWinId: sourceCloses ? fromWinId : null,
    targetWinId: toWinId,
    tab: landedTab,
  }
}

/**
 * Merge ALL tabs from `fromWinId` into `toWinId` in order and close `fromWinId`.
 * Supports merging a single-tab OR multi-tab folder window into a single-tab OR
 * multi-tab folder window (1->1, 1->N, N->1, N->N) via titlebar drag-to-merge.
 */
export function mergeAllTabsBetweenWindows(windows, { fromWinId, toWinId, toIndex, activate = true }) {
  const list = Array.isArray(windows) ? windows : []
  if (!fromWinId || !toWinId || fromWinId === toWinId) {
    return { windows: list, merged: false, movedCount: 0, closedSourceWinId: null, targetWinId: null }
  }
  const srcRaw = list.find((w) => w && w.id === fromWinId)
  const dstRaw = list.find((w) => w && w.id === toWinId)
  if (!srcRaw || !dstRaw || srcRaw.kind === 'trash' || dstRaw.kind === 'trash') {
    return { windows: list, merged: false, movedCount: 0, closedSourceWinId: null, targetWinId: null }
  }

  const srcWin = syncActiveTabFromWindow(srcRaw)
  const dstWin = syncActiveTabFromWindow(dstRaw)
  if (!Array.isArray(srcWin.tabs) || srcWin.tabs.length === 0) {
    return { windows: list, merged: false, movedCount: 0, closedSourceWinId: null, targetWinId: null }
  }

  const nextDstTabs = dstWin.tabs.slice()
  const usedIds = new Set(nextDstTabs.map((t) => t.id))
  const insertIdx =
    typeof toIndex === 'number' && Number.isFinite(toIndex)
      ? Math.max(0, Math.min(nextDstTabs.length, Math.round(toIndex)))
      : nextDstTabs.length

  const landedTabs = []
  let activatedTabId = dstWin.activeTabId
  for (const tab of srcWin.tabs) {
    let nextId = tab.id
    while (usedIds.has(nextId)) {
      nextId = 'ftab-' + Math.random().toString(36).slice(2, 10)
    }
    usedIds.add(nextId)
    const landed = nextId === tab.id ? tab : Object.assign({}, tab, { id: nextId })
    landedTabs.push(landed)
    if (tab.id === srcWin.activeTabId) {
      activatedTabId = landed.id
    }
  }
  if (activate && (!activatedTabId || activatedTabId === dstWin.activeTabId) && landedTabs.length > 0) {
    activatedTabId = landedTabs[landedTabs.length - 1].id
  }

  nextDstTabs.splice(insertIdx, 0, ...landedTabs)
  const updatedDst = projectActiveTabToWindow(
    Object.assign({}, dstWin, {
      tabs: nextDstTabs,
      activeTabId: activate ? activatedTabId : dstWin.activeTabId,
    }),
  )

  const nextWindows = []
  for (const w of list) {
    if (!w || w.id === fromWinId) continue
    nextWindows.push(w.id === toWinId ? updatedDst : w)
  }

  return {
    windows: nextWindows,
    merged: true,
    movedCount: landedTabs.length,
    closedSourceWinId: fromWinId,
    targetWinId: toWinId,
    tabs: landedTabs,
  }
}

/**
 * Tear off a tab from a multi-tab window (`tabs.length >= 2`) into a brand new window.
 */
export function tearOffFileTab(windows, { fromWinId, tabId, newWinId, x, y, w, h, zOrder }) {
  const list = Array.isArray(windows) ? windows : []
  const srcRaw = list.find((win) => win && win.id === fromWinId)
  if (!srcRaw) return { windows: list, tornOff: false, newWindow: null }

  const srcWin = syncActiveTabFromWindow(srcRaw)
  if (srcWin.tabs.length < 2) return { windows: list, tornOff: false, newWindow: null }

  const targetTabId = tabId || srcWin.activeTabId
  const srcIdx = srcWin.tabs.findIndex((t) => t.id === targetTabId)
  if (srcIdx < 0) return { windows: list, tornOff: false, newWindow: null }

  const detached = srcWin.tabs[srcIdx]
  const remaining = srcWin.tabs.slice()
  remaining.splice(srcIdx, 1)
  const nextSrcActive =
    srcWin.activeTabId === targetTabId ? remaining[Math.min(srcIdx, remaining.length - 1)].id : srcWin.activeTabId
  const updatedSrc = projectActiveTabToWindow(
    Object.assign({}, srcWin, { tabs: remaining, activeTabId: nextSrcActive }),
  )

  const freshId = String(newWinId || 'w-' + Math.random().toString(36).slice(2, 10))
  const newWindow = projectActiveTabToWindow({
    id: freshId,
    kind: detached.kind,
    path: detached.path,
    title: detached.title,
    x: Number.isFinite(Number(x)) ? Math.round(Number(x)) : Math.round((srcWin.x || 40) + 28),
    y: Number.isFinite(Number(y)) ? Math.round(Number(y)) : Math.round((srcWin.y || 40) + 28),
    w: Number.isFinite(Number(w)) ? Math.round(Number(w)) : srcWin.w || 680,
    h: Number.isFinite(Number(h)) ? Math.round(Number(h)) : srcWin.h || 460,
    independent: false,
    parent: null,
    maximized: false,
    minimized: false,
    tile: null,
    sidebarExpanded: srcWin.sidebarExpanded === true,
    restore: null,
    sizeEpoch: 0,
    input: '',
    previewData: null,
    previewError: '',
    previewLoading: false,
    previewPdfUrl: '',
    previewWrap: srcWin.previewWrap === true,
    listWidths: srcWin.listWidths ? Object.assign({}, srcWin.listWidths) : undefined,
    zOrder: Number.isFinite(Number(zOrder)) ? Number(zOrder) : (srcWin.zOrder || 0) + 1,
    tabs: [Object.assign({}, detached, { parent: null })],
    activeTabId: detached.id,
  })

  const nextWindows = list.map((win) => (win && win.id === fromWinId ? updatedSrc : win)).concat([newWindow])
  return { windows: nextWindows, tornOff: true, newWindow }
}

/**
 * Whitelisted tab metadata for `desktop-cache.js` persistence.
 * Strips heavy `entries` / `previewData` so inactive tabs lazy-load on cold boot.
 */
export function sanitizePersistedTabs(rawTabs, fallbackWin) {
  const list = Array.isArray(rawTabs) ? rawTabs : []
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const id = String(item.id || '').trim() || 'ftab-' + out.length
    if (seen.has(id)) continue
    seen.add(id)
    const kind = item.kind === 'trash' ? 'trash' : 'folder'
    const p = String(item.path || '')
    const rawHist = Array.isArray(item.history)
      ? item.history.filter((x) => typeof x === 'string' && x.length > 0)
      : p
        ? [p]
        : []
    const drop = rawHist.length > MAX_TAB_HISTORY ? rawHist.length - MAX_TAB_HISTORY : 0
    const history = drop > 0 ? rawHist.slice(-MAX_TAB_HISTORY) : rawHist
    const rawIdx = Number(item.historyIndex)
    const historyIndex =
      history.length === 0
        ? 0
        : Number.isFinite(rawIdx)
          ? Math.max(0, Math.min(history.length - 1, Math.round(rawIdx) - drop))
          : Math.max(0, history.length - 1)
    out.push({
      id,
      kind,
      path: p,
      title: String(item.title || defaultTabTitle(p, kind)),
      parent: item.parent || null,
      viewMode: safeViewMode(item.viewMode),
      sortKey: String(item.sortKey || 'name'),
      sortDir: item.sortDir === 'desc' ? 'desc' : 'asc',
      dirsFirst: item.dirsFirst !== false,
      dirsFirstPinned: item.dirsFirstPinned === true,
      history,
      historyIndex,
      previewPath: String(item.previewPath || ''),
      selection: Array.isArray(item.selection) ? item.selection.filter((x) => typeof x === 'string').slice(0, 200) : [],
      anchor: item.anchor ? String(item.anchor) : '',
    })
  }
  if (out.length === 0 && fallbackWin) {
    out.push({
      id: 'ftab-' + String(fallbackWin.id || 'root') + '-0',
      kind: fallbackWin.kind === 'trash' ? 'trash' : 'folder',
      path: String(fallbackWin.path || ''),
      title: String(fallbackWin.title || defaultTabTitle(fallbackWin.path, fallbackWin.kind)),
      viewMode: safeViewMode(fallbackWin.viewMode),
      sortKey: String(fallbackWin.sortKey || 'name'),
      sortDir: fallbackWin.sortDir === 'desc' ? 'desc' : 'asc',
      dirsFirst: fallbackWin.dirsFirst !== false,
      dirsFirstPinned: fallbackWin.dirsFirstPinned === true,
      history: Array.isArray(fallbackWin.history) ? fallbackWin.history.slice(-MAX_TAB_HISTORY) : [],
      historyIndex: Math.max(
        0,
        Math.min(
          Math.max(
            0,
            (Array.isArray(fallbackWin.history) ? Math.min(fallbackWin.history.length, MAX_TAB_HISTORY) : 0) - 1,
          ),
          (Number(fallbackWin.historyIndex) || 0) -
            (Array.isArray(fallbackWin.history) && fallbackWin.history.length > MAX_TAB_HISTORY
              ? fallbackWin.history.length - MAX_TAB_HISTORY
              : 0),
        ),
      ),
      previewPath: String(fallbackWin.previewPath || ''),
      selection: Array.isArray(fallbackWin.selection) ? fallbackWin.selection.slice(0, 200) : [],
      anchor: fallbackWin.anchor ? String(fallbackWin.anchor) : '',
    })
  }
  return out
}

// Pure keyboard navigation, type-ahead jump selection, and dotfile/search/type
// filtering for folder windows and the desktop grid.
// Zero DOM access and zero module-level mutable state.
import { samePath } from '../core/paths.js'

export const WINDOW_GRID_CELL_W = 64
export const WINDOW_GRID_CELL_H = 76
export const WINDOW_GRID_COL_GAP = 2
export const WINDOW_GRID_ROW_GAP = 5
export const WINDOW_GRID_PAD_X = 16
export const WINDOW_GRID_PAD_Y = 16

const DOC_EXTS = Object.freeze(
  Object.assign(Object.create(null), {
    md: true,
    markdown: true,
    pdf: true,
    txt: true,
    doc: true,
    docx: true,
    xls: true,
    xlsx: true,
    ppt: true,
    pptx: true,
    csv: true,
    rtf: true,
    log: true,
  }),
)
const CODE_EXTS = Object.freeze(
  Object.assign(Object.create(null), {
    js: true,
    mjs: true,
    cjs: true,
    ts: true,
    tsx: true,
    jsx: true,
    json: true,
    py: true,
    go: true,
    rs: true,
    c: true,
    cpp: true,
    h: true,
    hpp: true,
    java: true,
    cs: true,
    html: true,
    css: true,
    scss: true,
    yml: true,
    yaml: true,
    toml: true,
    sh: true,
    ps1: true,
    sql: true,
    xml: true,
    ini: true,
    env: true,
  }),
)
const IMG_EXTS = Object.freeze(
  Object.assign(Object.create(null), {
    png: true,
    jpg: true,
    jpeg: true,
    gif: true,
    webp: true,
    bmp: true,
    svg: true,
    ico: true,
    avif: true,
  }),
)

/** Compute exact column count for a window grid given its width, cell width and column gap. */
export function computeGridColumns(bodyWidth, cellW = WINDOW_GRID_CELL_W, colGap = WINDOW_GRID_COL_GAP) {
  const width = Number(bodyWidth) || 0
  if (width <= 0) return 1
  const w = Number(cellW) > 0 ? Number(cellW) : WINDOW_GRID_CELL_W
  const gap = Number.isFinite(Number(colGap)) && Number(colGap) >= 0 ? Number(colGap) : WINDOW_GRID_COL_GAP
  return Math.max(1, Math.floor((width - WINDOW_GRID_PAD_X + gap) / (w + gap)))
}

/** True for dotfiles / hidden entries starting with `.`. Accepts either an entry object or a name string. */
export function isHiddenDotfile(entryOrName) {
  const name = typeof entryOrName === 'string' ? entryOrName : String((entryOrName && entryOrName.name) || '')
  return name.length > 1 && name.startsWith('.') && name !== '..'
}

/** Match an entry against the in-window search type chip ('all' | 'doc' | 'code' | 'img'). */
export function matchesSearchTypeFilter(entry, typeFilter) {
  const mode = String(typeFilter || 'all')
  if (mode === 'all') return true
  if (!entry || entry.dir) return false
  const name = String(entry.name || '')
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return false
  const ext = name.slice(dot + 1).toLowerCase()
  if (mode === 'doc') return Boolean(DOC_EXTS[ext])
  if (mode === 'code') return Boolean(CODE_EXTS[ext])
  if (mode === 'img') return Boolean(IMG_EXTS[ext])
  return true
}

/** Filter a directory listing by hidden dotfiles, search query and type filter. */
export function filterWindowEntries(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : []
  const showHidden = options.showHidden === true
  const query = String(options.query || '')
    .trim()
    .toLowerCase()
  const typeFilter = String(options.typeFilter || 'all')
  return list.filter((entry) => {
    if (!entry) return false
    if (!showHidden && isHiddenDotfile(entry)) return false
    if (query) {
      const name = String(entry.name || '').toLowerCase()
      const rel = String(entry.relDir || '').toLowerCase()
      if (!name.includes(query) && !rel.includes(query)) return false
    }
    if (!matchesSearchTypeFilter(entry, typeFilter)) return false
    return true
  })
}

/**
 * Resolve ArrowUp/ArrowDown/ArrowLeft/ArrowRight navigation with optional
 * Shift range extension for Window Grid, List, and Desktop column/row flow.
 */
export function resolveArrowNavigation(options = {}) {
  const entries = Array.isArray(options.entries) ? options.entries : []
  if (entries.length === 0) return null
  const key = String(options.key || '')
  if (key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'ArrowLeft' && key !== 'ArrowRight') return null

  const selection = Array.isArray(options.selection) ? options.selection : []
  const anchorPath = options.anchor || (selection.length > 0 ? selection[0] : null)
  const focusPath = selection.length > 0 ? selection[selection.length - 1] : null
  const currentIdx = focusPath ? entries.findIndex((entry) => entry && samePath(entry.path, focusPath)) : -1

  const isVerticalFlow = options.desktopFlow === 'vertical'
  const cols = Math.max(1, Math.floor(Number(options.cols) || 1))
  const rows = Math.max(1, Math.floor(Number(options.desktopRows) || 6))

  let step = 0
  if (isVerticalFlow) {
    if (key === 'ArrowDown') step = 1
    else if (key === 'ArrowUp') step = -1
    else if (key === 'ArrowRight') step = rows
    else if (key === 'ArrowLeft') step = -rows
  } else {
    if (key === 'ArrowRight') step = 1
    else if (key === 'ArrowLeft') step = -1
    else if (key === 'ArrowDown') step = cols
    else if (key === 'ArrowUp') step = -cols
  }

  let nextIdx
  if (currentIdx < 0) {
    nextIdx = step < 0 ? entries.length - 1 : 0
  } else {
    nextIdx = Math.max(0, Math.min(entries.length - 1, currentIdx + step))
  }

  const targetEntry = entries[nextIdx]
  if (!targetEntry || !targetEntry.path) return null

  if (options.shiftKey && anchorPath) {
    const anchorIdx = entries.findIndex((entry) => entry && samePath(entry.path, anchorPath))
    if (anchorIdx >= 0) {
      const from = Math.min(anchorIdx, nextIdx)
      const to = Math.max(anchorIdx, nextIdx)
      // Place targetEntry at the end so subsequent Shift+Arrow steps continue from the active edge.
      const range = entries
        .slice(from, to + 1)
        .map((entry) => entry && entry.path)
        .filter(Boolean)
      const orderedSelection = nextIdx < anchorIdx ? range.slice().reverse() : range
      return {
        selection: orderedSelection,
        anchor: entries[anchorIdx].path,
        index: nextIdx,
        entry: targetEntry,
      }
    }
  }

  return {
    selection: [targetEntry.path],
    anchor: targetEntry.path,
    index: nextIdx,
    entry: targetEntry,
  }
}

/** Find the best type-ahead jump match (prefix match preferred over substring). */
export function findTypeaheadMatch(entries, rawQuery) {
  const query = String(rawQuery || '')
    .trim()
    .toLowerCase()
  if (!query || !Array.isArray(entries) || entries.length === 0) return null
  for (const entry of entries) {
    if (
      entry &&
      String(entry.name || '')
        .toLowerCase()
        .startsWith(query)
    )
      return entry
  }
  for (const entry of entries) {
    if (
      entry &&
      String(entry.name || '')
        .toLowerCase()
        .includes(query)
    )
      return entry
  }
  return null
}

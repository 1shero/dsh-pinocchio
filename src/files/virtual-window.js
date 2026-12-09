// Pure virtualized viewport slice math for large directories (>120 entries)
// across both compact 64x76 Grid view and 30px List view.
// Zero DOM access and zero module-level mutable state.
import { WINDOW_GRID_CELL_H, WINDOW_GRID_ROW_GAP } from './keyboard-nav.js'

export const VIRTUAL_THRESHOLD = 120
export const VIRTUAL_LIST_ROW_H = 30
export const VIRTUAL_GRID_ROW_STEP = WINDOW_GRID_CELL_H + WINDOW_GRID_ROW_GAP

/**
 * Compute visible entry indices and spacer geometry for a scrollable file list
 * or compact grid. Directories at or below `VIRTUAL_THRESHOLD` render directly.
 */
export function computeVirtualSlice(options = {}) {
  const totalCount = Math.max(0, Math.floor(Number(options.totalCount) || 0))
  const viewMode = options.viewMode === 'list' ? 'list' : 'grid'
  const cols = viewMode === 'list' ? 1 : Math.max(1, Math.floor(Number(options.cols) || 1))
  const customRowHeight = Number(options.rowHeight)
  const rowStep =
    viewMode === 'list'
      ? VIRTUAL_LIST_ROW_H
      : Number.isFinite(customRowHeight) && customRowHeight > 0
        ? customRowHeight
        : VIRTUAL_GRID_ROW_STEP

  if (totalCount <= VIRTUAL_THRESHOLD) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: totalCount,
      startRow: 0,
      endRow: Math.ceil(totalCount / cols),
      totalRows: Math.ceil(totalCount / cols),
      totalHeight: Math.ceil(totalCount / cols) * rowStep,
      offsetY: 0,
      cols,
      rowStep,
    }
  }

  const rawScrollTop = Math.max(0, Number(options.scrollTop) || 0)
  const viewportHeight = Math.max(rowStep, Number(options.viewportHeight) || 380)
  const overscan = Number.isFinite(Number(options.overscan))
    ? Math.max(1, Math.floor(Number(options.overscan)))
    : viewMode === 'list'
      ? 8
      : 3

  const totalRows = Math.ceil(totalCount / cols)
  const maxScrollTop = Math.max(0, totalRows * rowStep - viewportHeight)
  const scrollTop = Math.min(rawScrollTop, maxScrollTop)
  const maxStartRow = Math.max(0, totalRows - 1)
  const startRow = Math.min(maxStartRow, Math.max(0, Math.floor(scrollTop / rowStep) - overscan))
  const visibleRows = Math.ceil(viewportHeight / rowStep) + overscan * 2
  const endRow = Math.min(totalRows, startRow + visibleRows)
  const startIndex = startRow * cols
  const endIndex = Math.min(totalCount, endRow * cols)

  return {
    virtualized: true,
    startIndex,
    endIndex,
    startRow,
    endRow,
    totalRows,
    totalHeight: totalRows * rowStep,
    offsetY: startRow * rowStep,
    cols,
    rowStep,
  }
}

/**
 * Compute the scrollTop needed to keep `index` visible inside the viewport
 * (returns `null` when already visible).
 */
export function scrollTopForIndex(options = {}) {
  const index = Math.floor(Number(options.index))
  if (!Number.isFinite(index) || index < 0) return null
  const viewMode = options.viewMode === 'list' ? 'list' : 'grid'
  const cols = viewMode === 'list' ? 1 : Math.max(1, Math.floor(Number(options.cols) || 1))
  const customRowHeight = Number(options.rowHeight)
  const rowStep =
    viewMode === 'list'
      ? VIRTUAL_LIST_ROW_H
      : Number.isFinite(customRowHeight) && customRowHeight > 0
        ? customRowHeight
        : VIRTUAL_GRID_ROW_STEP
  const headerInset = viewMode === 'list' ? 28 : 8
  const scrollTop = Math.max(0, Number(options.scrollTop) || 0)
  const viewportHeight = Math.max(rowStep, Number(options.viewportHeight) || 380)

  const row = Math.floor(index / cols)
  const itemTop = row * rowStep
  const itemBottom = itemTop + rowStep
  const visibleHeight = Math.max(rowStep, viewportHeight - headerInset)

  if (itemTop < scrollTop) return itemTop
  if (itemBottom > scrollTop + visibleHeight) {
    return Math.max(0, itemBottom - visibleHeight + 10)
  }
  return null
}

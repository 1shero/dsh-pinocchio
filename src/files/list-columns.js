// File-list column geometry.
//
// The ListView owns the DOM event wiring; this module owns the column metadata
// and the pure width arithmetic. Widths are window view state (`win.listWidths`),
// not canonical panel state, so changing a column never touches panel layout.
import { clampColumnWidth } from '../ui/column-resize.js'

export const FILE_LIST_ICON_WIDTH = 24
export const FILE_LIST_GAP = 6
export const FILE_LIST_MAX_WIDTH = 600

export const FILE_LIST_COLUMNS = Object.freeze([
  { key: 'name', labelKey: 'name', width: 260, minWidth: 120 },
  { key: 'mtime', labelKey: 'modified', width: 132, minWidth: 80 },
  { key: 'size', labelKey: 'size', width: 84, minWidth: 60 },
  { key: 'type', labelKey: 'type', width: 110, minWidth: 70 },
])

function clampWidth(value, column) {
  return clampColumnWidth(value, {
    width: column.width,
    minWidth: Math.max(24, column.minWidth),
    maxWidth: FILE_LIST_MAX_WIDTH,
  })
}

/** Default widths keyed by column. */
export function defaultListWidths() {
  const widths = {}
  for (const column of FILE_LIST_COLUMNS) widths[column.key] = column.width
  return widths
}

/**
 * Normalize persisted/view widths: unknown keys are dropped, missing or
 * invalid values fall back to the column default, and every value is clamped.
 */
export function normalizeListWidths(value) {
  const source = value && typeof value === 'object' ? value : {}
  const widths = {}
  for (const column of FILE_LIST_COLUMNS) {
    widths[column.key] = clampWidth(source[column.key], column)
  }
  return widths
}

/** Resize one column and return a new width map. */
export function resizeListWidth(widths, key, width) {
  const column = FILE_LIST_COLUMNS.find((item) => item.key === key)
  if (!column) return normalizeListWidths(widths)
  const next = normalizeListWidths(widths)
  next[key] = clampWidth(width, column)
  return next
}

/**
 * CSS `grid-template-columns` for the header and every row.
 *
 * The icon column is fixed; data columns use their persisted widths so a drag
 * is visible immediately. The List container scrolls horizontally when the
 * configured total exceeds the panel.
 */
export function listColumnTemplate(widths) {
  const clean = normalizeListWidths(widths)
  const tracks = [FILE_LIST_ICON_WIDTH + 'px']
  for (const column of FILE_LIST_COLUMNS) tracks.push(clean[column.key] + 'px')
  return tracks.join(' ')
}

/** Minimum content width (tracks + gaps) for one list row. */
export function listColumnsMinWidth(widths) {
  const clean = normalizeListWidths(widths)
  const tracks = FILE_LIST_ICON_WIDTH + FILE_LIST_COLUMNS.reduce((sum, column) => sum + clean[column.key], 0)
  return tracks + FILE_LIST_GAP * FILE_LIST_COLUMNS.length
}

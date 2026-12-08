/**
 * Pure Layer-2 Miller Columns (Column View) chain & navigation model.
 *
 * Keeps zero DOM state and zero redundant mini-preview column (preview lives in
 * the shared right Preview panel).
 */

export const DEFAULT_COLUMN_WIDTH = 200
export const MIN_COLUMN_WIDTH = 140
export const MAX_COLUMN_WIDTH = 380

function normKey(value) {
  return String(value || '')
    .replace(/\//g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase()
}

export function clampColumnWidth(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_COLUMN_WIDTH
  return Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, Math.round(n)))
}

/** Estimate an ideal column width in pixels for auto-fit double-click on a resizer. */
export function autoFitColumnWidth(entries) {
  const list = Array.isArray(entries) ? entries : []
  let maxUnits = 10
  for (const entry of list) {
    const name = String((entry && entry.name) || '')
    let units = 0
    for (let i = 0; i < name.length; i += 1) {
      // CJK / full-width characters take ~1.7x Latin width.
      units += name.charCodeAt(i) > 255 ? 1.7 : 1
    }
    if (units > maxUnits) maxUnits = units
  }
  // Icon (22px) + padding/gaps (34px) + chevron (18px) + text width (~7.2px/unit)
  return clampColumnWidth(76 + maxUnits * 7.2)
}

/**
 * Build the ordered list of Miller columns starting from `rootPath` and
 * following `trail` (each element is the selected entry path in column `i`;
 * when that entry is a directory, column `i + 1` displays its children).
 *
 * @param {string} rootPath
 * @param {string[]} trail
 * @param {Record<string, Array<{path: string, name: string, dir?: boolean}>>} entriesByPath
 * @param {(entries: Array) => Array} [sortEntries]
 */
export function buildColumnChain(rootPath, trail, entriesByPath, sortEntries) {
  const root = String(rootPath || '')
  if (!root) return []
  const cache = entriesByPath && typeof entriesByPath === 'object' ? entriesByPath : {}
  const lookup = (dirPath) => {
    if (Object.prototype.hasOwnProperty.call(cache, dirPath)) return cache[dirPath]
    const targetKey = normKey(dirPath)
    for (const k of Object.keys(cache)) {
      if (normKey(k) === targetKey) return cache[k]
    }
    return null
  }
  const sort = typeof sortEntries === 'function' ? sortEntries : (arr) => arr
  const rawTrail = Array.isArray(trail) ? trail : []

  const columns = []
  let currentDir = root
  for (let colIdx = 0; colIdx <= rawTrail.length; colIdx += 1) {
    const rawEntries = lookup(currentDir)
    const loading = !Array.isArray(rawEntries)
    const entries = loading ? [] : sort(rawEntries)
    const selectedPath = rawTrail[colIdx] || ''
    const selectedEntry = selectedPath
      ? entries.find((e) => e && normKey(e.path) === normKey(selectedPath)) || null
      : null
    columns.push({
      colIdx,
      dirPath: currentDir,
      entries,
      loading,
      selectedPath: selectedEntry ? selectedEntry.path : selectedPath,
      selectedEntry,
    })
    if (!selectedEntry || !selectedEntry.dir) break
    currentDir = selectedEntry.path
  }
  return columns
}

/**
 * Compute updated `columnTrail` when clicking an item in `colIdx`.
 */
export function selectInColumnTrail(trail, colIdx, entryPath) {
  const next = Array.isArray(trail) ? trail.slice(0, Math.max(0, colIdx)) : []
  if (entryPath) next[colIdx] = entryPath
  return next
}

/**
 * Keyboard navigation across Miller Columns (`ArrowUp/Down/Left/Right`, `Home`, `End`).
 */
export function stepColumnSelection(columns, activeColIdx, key) {
  const cols = Array.isArray(columns) ? columns : []
  if (cols.length === 0) return null
  const colIdx = Math.max(0, Math.min(cols.length - 1, Number(activeColIdx) || 0))
  const col = cols[colIdx]
  if (!col) return null

  if (key === 'ArrowUp' || key === 'ArrowDown' || key === 'Home' || key === 'End') {
    if (col.entries.length === 0) return null
    const curIdx = col.entries.findIndex((e) => e && e.path === col.selectedPath)
    let nextIdx = curIdx
    if (key === 'Home') nextIdx = 0
    else if (key === 'End') nextIdx = col.entries.length - 1
    else if (key === 'ArrowDown') nextIdx = curIdx < 0 ? 0 : Math.min(col.entries.length - 1, curIdx + 1)
    else if (key === 'ArrowUp') nextIdx = curIdx < 0 ? col.entries.length - 1 : Math.max(0, curIdx - 1)
    const entry = col.entries[nextIdx]
    if (!entry) return null
    return {
      colIdx,
      entry,
      trail: selectInColumnTrail(
        cols.map((c) => c.selectedPath),
        colIdx,
        entry.path,
      ),
    }
  }

  if (key === 'ArrowRight') {
    const nextCol = cols[colIdx + 1]
    if (!nextCol) return null
    if (nextCol.entries.length === 0) return { colIdx: colIdx + 1, entry: null, trail: cols.map((c) => c.selectedPath) }
    const first = nextCol.entries[0]
    return {
      colIdx: colIdx + 1,
      entry: first,
      trail: selectInColumnTrail(
        cols.map((c) => c.selectedPath),
        colIdx + 1,
        first.path,
      ),
    }
  }

  if (key === 'ArrowLeft') {
    if (colIdx <= 0) return null
    const prevCol = cols[colIdx - 1]
    return {
      colIdx: colIdx - 1,
      entry: prevCol.selectedEntry || null,
      trail: cols.slice(0, colIdx).map((c) => c.selectedPath),
    }
  }

  return null
}

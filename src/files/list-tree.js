/**
 * Pure Layer-2 List View inline disclosure tree flattener & keyboard helper.
 *
 * Flattens root entries + any expanded subfolder subtrees into a single array
 * of `{ entry, depth, expanded, loading, parentPath }` rows so the existing
 * `>120`-item virtualizer (`virtual-window.js`) works unchanged with zero
 * recursive DOM nesting overhead.
 */

function normKey(value) {
  const raw = String(value || '')
    .replace(/\//g, '\\')
    .toLowerCase()
  if (raw === '\\') return '\\'
  return raw.replace(/\\+$/, '')
}

export function isPathExpanded(expandedPaths, dirPath) {
  const target = normKey(dirPath)
  if (!target) return false
  for (const item of Array.isArray(expandedPaths) ? expandedPaths : []) {
    if (normKey(item) === target) return true
  }
  return false
}

export function toggleExpandedPath(expandedPaths, dirPath, forceState) {
  const list = Array.isArray(expandedPaths) ? expandedPaths.slice() : []
  const target = normKey(dirPath)
  if (!target) return list
  const idx = list.findIndex((item) => normKey(item) === target)
  const wantOpen = forceState === undefined ? idx < 0 : forceState === true
  if (wantOpen && idx < 0) {
    list.push(dirPath)
  } else if (!wantOpen && idx >= 0) {
    list.splice(idx, 1)
  }
  return list
}

function lookupChildren(childrenByPath, dirPath) {
  if (!childrenByPath || typeof childrenByPath !== 'object') return null
  if (Object.prototype.hasOwnProperty.call(childrenByPath, dirPath)) return childrenByPath[dirPath]
  const target = normKey(dirPath)
  for (const key of Object.keys(childrenByPath)) {
    if (normKey(key) === target) return childrenByPath[key]
  }
  return null
}

/**
 * Flatten root entries + recursively expanded subfolders.
 * Each level is sorted independently using `sortEntries` (per-level sorting).
 * Guarded against cycles and excessive depth (maxDepth = 12).
 */
export function flattenListTree(rootEntries, expandedPaths, childrenByPath, sortEntries, maxDepth = 12) {
  const sort = typeof sortEntries === 'function' ? sortEntries : (arr) => arr
  const rows = []
  const visitedDirs = new Set()

  function walk(list, depth, parentPath) {
    const sorted = sort(Array.isArray(list) ? list : [])
    for (const entry of sorted) {
      if (!entry || !entry.path) continue
      const isDir = entry.dir === true
      const expanded = isDir && depth < maxDepth && isPathExpanded(expandedPaths, entry.path)
      const rawChildren = expanded ? lookupChildren(childrenByPath, entry.path) : null
      const loading = expanded && !Array.isArray(rawChildren)
      rows.push({
        entry,
        depth,
        expanded,
        loading,
        parentPath: parentPath || '',
      })
      if (expanded && Array.isArray(rawChildren) && rawChildren.length > 0) {
        const key = normKey(entry.path)
        if (!visitedDirs.has(key)) {
          visitedDirs.add(key)
          walk(rawChildren, depth + 1, entry.path)
        }
      }
    }
  }

  walk(rootEntries, 0, '')
  return rows
}

/**
 * Finder-like keyboard navigation for inline List Tree disclosure:
 *   - `ArrowRight`: on collapsed folder -> expand; on expanded folder with child -> focus first child.
 *   - `ArrowLeft`: on expanded folder -> collapse; on nested item (`depth > 0`) -> focus parent folder.
 */
export function stepListTreeKey(flatRows, focusedPath, key) {
  const rows = Array.isArray(flatRows) ? flatRows : []
  const targetKey = normKey(focusedPath)
  const idx = targetKey ? rows.findIndex((row) => row && row.entry && normKey(row.entry.path) === targetKey) : -1
  if (idx < 0) return null
  const row = rows[idx]

  if (key === 'ArrowRight') {
    if (!row.entry.dir) return null
    if (!row.expanded) return { action: 'expand', path: row.entry.path }
    const nextRow = rows[idx + 1]
    if (nextRow && nextRow.depth > row.depth) {
      return { action: 'focus', path: nextRow.entry.path }
    }
    return null
  }

  if (key === 'ArrowLeft') {
    if (row.entry.dir && row.expanded) {
      return { action: 'collapse', path: row.entry.path }
    }
    if (row.depth > 0 && row.parentPath) {
      return { action: 'focus', path: row.parentPath }
    }
    return null
  }

  return null
}

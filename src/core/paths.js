// Small path helpers shared by the file browser and the AI column.
// Strings only: the UI receives Windows paths from the host and compares them here.

/**
 * Canonical form for path comparison: `\` separators, no trailing separator,
 * lower-case (Windows semantics). A drive root keeps its identity (`C:\` → `C:`),
 * so the root and a bare drive compare equal.
 */
export function normalizePathKey(value) {
  return String(value || '')
    .trim()
    .replace(/[\\/]+/g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase()
}

function pathComparisonKey(value) {
  return normalizePathKey(value)
}

/** A drive root (`C:\`, `C:/`, `C:`), UNC share root (`\\server\share`), or POSIX root (`/`). */
export function isRootPath(text) {
  const value = String(text || '').trim()
  if (!value) return false
  return (
    /^[A-Za-z]:[\\/]*$/.test(value) || /^[\\/]+$/.test(value) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+[\\/]*$/.test(value)
  )
}

/** True when the file panel can navigate to a parent directory above `currentPath`. */
export function canNavigateUp(currentPath, parentPath) {
  const current = String(currentPath || '').trim()
  if (!current || isRootPath(current)) return false
  const parent = String(parentPath || '').trim() || dirName(current)
  if (!parent) return false
  return !samePath(parent, current)
}

/** Last segment of a path; keeps a drive root as `C:\`. */
export function baseName(target) {
  const parts = String(target || '')
    .split(/[\\/]+/)
    .filter(Boolean)
  if (parts.length === 0) return String(target || '')
  const last = parts[parts.length - 1]
  return /^[A-Za-z]:$/.test(last) ? last + '\\' : last
}

/** Parent of a path; trailing separators are dropped first, and a root keeps itself. */
export function dirName(target) {
  const text = String(target || '')
  if (!text || isRootPath(text)) return text
  const trimmed = text.replace(/[\\/]+$/, '')
  const cut = trimmed.replace(/[\\/][^\\/]+$/, '')
  if (cut === trimmed) return trimmed
  return /^[A-Za-z]:$/.test(cut) ? cut + '\\' : cut
}

/** Case-insensitive, separator-insensitive comparison used throughout the panel. */
export function samePath(a, b) {
  if (!a || !b) return false
  return pathComparisonKey(a) === pathComparisonKey(b)
}

/**
 * True when `child` is `parent` itself or somewhere below it.
 * Separators and case are normalized, and a sibling prefix (`D:\Work2` vs
 * `D:\Work`) never counts as containment.
 */
export function isPathUnder(parent, child) {
  const base = pathComparisonKey(parent)
  const target = pathComparisonKey(child)
  if (!base || !target) return false
  if (target === base) return true
  return target.startsWith(base + '\\')
}

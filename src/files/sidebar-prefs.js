// Pure Finder sidebar preferences: per-section collapse, star-favorites (which
// stay visible even when their section is folded), and localStorage persistence.
// Zero DOM access and zero module-level mutable state.

export const SIDEBAR_PREFS_KEY = 'dsh-fm-sidebar-prefs-v1'

export const DEFAULT_SIDEBAR_PREFS = Object.freeze({
  collapsed: Object.freeze({}),
  starred: Object.freeze([]),
})

/** Normalize a file/drive path for stable star matching across slash/case variations. */
export function normalizeSidebarPathKey(rawPath) {
  const cleaned = String(rawPath || '')
    .trim()
    .replace(/\//g, '\\')
  if (!cleaned) return ''
  if (/^\\+$/.test(cleaned)) return '\\'
  if (/^[a-zA-Z]:\\*$/.test(cleaned)) {
    return cleaned.slice(0, 2).toLowerCase() + '\\'
  }
  if (/^\\\\[^\\]+\\[^\\]+\\*$/.test(cleaned)) {
    return cleaned.replace(/\\+$/, '').toLowerCase()
  }
  return cleaned.replace(/\\+$/, '').toLowerCase()
}

export function sanitizeSidebarPrefs(raw) {
  if (!raw || typeof raw !== 'object') {
    return { collapsed: {}, starred: [] }
  }
  const collapsed = {}
  if (raw.collapsed && typeof raw.collapsed === 'object') {
    for (const [key, val] of Object.entries(raw.collapsed)) {
      if (key && val === true) collapsed[String(key)] = true
    }
  }
  const starred = []
  const seen = {}
  if (Array.isArray(raw.starred)) {
    for (const entry of raw.starred) {
      const k = normalizeSidebarPathKey(entry)
      if (!k || seen[k]) continue
      seen[k] = true
      starred.push(k)
    }
  }
  return { collapsed, starred }
}

export function loadSidebarPrefs(storage) {
  const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!store || typeof store.getItem !== 'function') return { collapsed: {}, starred: [] }
  try {
    const raw = store.getItem(SIDEBAR_PREFS_KEY)
    if (!raw) return { collapsed: {}, starred: [] }
    return sanitizeSidebarPrefs(JSON.parse(raw))
  } catch {
    return { collapsed: {}, starred: [] }
  }
}

export function saveSidebarPrefs(storage, prefs) {
  const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!store || typeof store.setItem !== 'function') return false
  try {
    store.setItem(SIDEBAR_PREFS_KEY, JSON.stringify(sanitizeSidebarPrefs(prefs)))
    return true
  } catch {
    return false
  }
}

export function isSidebarPathStarred(prefs, targetPath) {
  const key = normalizeSidebarPathKey(targetPath)
  if (!key) return false
  const list = prefs && Array.isArray(prefs.starred) ? prefs.starred : []
  return list.indexOf(key) >= 0
}

export function toggleSidebarStar(prefs, targetPath) {
  const clean = sanitizeSidebarPrefs(prefs)
  const key = normalizeSidebarPathKey(targetPath)
  if (!key) return clean
  const exists = clean.starred.indexOf(key) >= 0
  const nextStarred = exists ? clean.starred.filter((k) => k !== key) : clean.starred.concat([key])
  return { collapsed: clean.collapsed, starred: nextStarred }
}

export function toggleSidebarCollapsed(prefs, sectionId) {
  const clean = sanitizeSidebarPrefs(prefs)
  const id = String(sectionId || '')
  if (!id) return clean
  const nextCollapsed = Object.assign({}, clean.collapsed)
  if (nextCollapsed[id]) delete nextCollapsed[id]
  else nextCollapsed[id] = true
  return { collapsed: nextCollapsed, starred: clean.starred }
}

export function setAllSidebarCollapsed(prefs, sectionIds, collapsed) {
  const clean = sanitizeSidebarPrefs(prefs)
  const nextCollapsed = {}
  if (collapsed) {
    for (const id of Array.isArray(sectionIds) ? sectionIds : []) {
      if (id) nextCollapsed[String(id)] = true
    }
  }
  return { collapsed: nextCollapsed, starred: clean.starred }
}

/**
 * Apply collapse & star preferences onto sidebar sections:
 * - Starred items sort to the top of their section (preserving relative order).
 * - When a section is collapsed, starred items remain visible while unstarred items fold away.
 */
export function applySidebarPrefsToSections(sections, prefs) {
  const clean = sanitizeSidebarPrefs(prefs)
  const starredMap = {}
  for (const k of clean.starred) starredMap[k] = true
  return (Array.isArray(sections) ? sections : []).map((sec) => {
    const rawItems = Array.isArray(sec && sec.items) ? sec.items : []
    const starredItems = []
    const regularItems = []
    for (const item of rawItems) {
      const starred = Boolean(item && starredMap[normalizeSidebarPathKey(item.path)])
      const annotated = Object.assign({}, item, { starred })
      if (starred) starredItems.push(annotated)
      else regularItems.push(annotated)
    }
    const sorted = starredItems.concat(regularItems)
    const collapsed = Boolean(sec && sec.id && clean.collapsed[sec.id])
    const visible = collapsed ? starredItems : sorted
    return Object.assign({}, sec, {
      collapsed,
      totalCount: sorted.length,
      starredCount: starredItems.length,
      hiddenCount: sorted.length - visible.length,
      items: visible,
    })
  })
}

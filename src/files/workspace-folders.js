// Blue workspace-root folder markers, shared by every folder surface.
//
// The file grid/list and the workspace-manager cards must agree on what a
// workspace root looks like. This module owns both halves:
//
// - a normalized, in-memory root-path index derived from the live workspace
//   list (`state.workspaces`, itself the `workspaceState` projection). It never
//   issues RPCs and never keeps a second workspace model: the index is a pure
//   function of the array identity, rebuilt when the store patches that array;
// - the folder glyph and its `data-*` contract. Colors never come from an emoji
//   font, so the blue root / yellow normal distinction is testable and stable.
//
// Only an exact root path matches. A child folder keeps the normal yellow glyph
// even though its path starts with the workspace root text. There is no
// archived-workspace presentation: deleting a workspace returns its folder to
// the normal yellow state.
//
// The glyph itself is 1em; the grid context sizes it to 50px and the list row
// keeps its compact 16px, so the file-icon pipeline is untouched.

export const WORKSPACE_FOLDER_KIND = 'workspace'
export const NORMAL_FOLDER_KIND = 'normal'

/**
 * Comparison key for a Windows folder path: separators folded to `/`, repeated
 * separators collapsed, trailing separators removed, case folded. A UNC prefix
 * stays doubled so `//server/share` cannot collide with a drive-relative
 * `/server/share`.
 */
export function workspacePathKey(value) {
  let text = String(value == null ? '' : value).trim()
  if (!text) return ''
  text = text.replace(/\\/g, '/')
  const unc = text.slice(0, 2) === '//'
  text = text.replace(/\/{2,}/g, '/')
  if (unc) text = '/' + text
  text = text.replace(/\/+$/, '')
  return text.toLowerCase()
}

/**
 * Read-only normalized root index: key -> `{ key }`. It deliberately copies no
 * workspace fields (no id/title/session list): the path key is all this icon
 * layer needs.
 *
 * Built from `workspaceState` items ({ id, path, title, sessionIds }). Duplicate
 * spellings of one path keep the first entry, which makes the result
 * deterministic for overlapping registries.
 */
export function buildWorkspaceRootIndex(workspaces) {
  const index = new Map()
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    if (!workspace || typeof workspace !== 'object') continue
    const key = workspacePathKey(workspace.path)
    if (!key || index.has(key)) continue
    index.set(key, Object.freeze({ key }))
  }
  return index
}

function sameStringList(left, right) {
  const a = Array.isArray(left) ? left : []
  const b = Array.isArray(right) ? right : []
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Compare a live store snapshot's workspace projection against a freshly polled
 * `workspaceState` payload so periodic polling avoids redundant store patches
 * while still propagating new, removed, or renamed workspaces immediately.
 */
export function sameWorkspaceProjection(prevState, nextItems, nextArchived, nextPinned) {
  const prev = prevState && typeof prevState === 'object' ? prevState : {}
  if (!sameStringList(prev.archivedIds, nextArchived)) return false
  if (!sameStringList(prev.pinnedIds, nextPinned)) return false
  const prevItems = Array.isArray(prev.workspaces) ? prev.workspaces : []
  const nextList = Array.isArray(nextItems) ? nextItems : []
  if (prevItems.length !== nextList.length) return false
  for (let i = 0; i < prevItems.length; i += 1) {
    const a = prevItems[i]
    const b = nextList[i]
    if (!a || !b) return false
    if (a.id !== b.id || a.path !== b.path || (a.title || '') !== (b.title || '')) return false
    if (!sameStringList(a.sessionIds, b.sessionIds)) return false
  }
  return true
}

/**
 * Instance-level workspace-root lookup. The workspaces array is replaced by
 * every store patch, so identity is the cache key: rendering 50+ workspace
 * items costs one index build per workspace-state change, never one per item.
 */
export function createWorkspaceFolders(deps) {
  const getState = deps && typeof deps.getState === 'function' ? deps.getState : () => null
  let cachedWorkspaces = null
  let cachedIndex = null

  function workspaces() {
    const state = getState() || {}
    return Array.isArray(state.workspaces) ? state.workspaces : []
  }

  function index() {
    const list = workspaces()
    if (list !== cachedWorkspaces || cachedIndex === null) {
      cachedWorkspaces = list
      cachedIndex = buildWorkspaceRootIndex(list)
    }
    return cachedIndex
  }

  function rootForPath(path) {
    const key = workspacePathKey(path)
    if (!key) return null
    return index().get(key) || null
  }

  function rootForEntry(entry) {
    if (!entry || !entry.dir || !entry.path) return null
    return rootForPath(entry.path)
  }

  /**
   * The raw workspace record for an exact root entry, for actions that need the
   * workspace id (the context-menu "delete workspace" action). Matching uses the
   * same normalized key as the glyph, so case and separators cannot drift.
   */
  function workspaceForEntry(entry) {
    const root = rootForEntry(entry)
    if (!root) return null
    return workspaces().find((workspace) => workspace && workspacePathKey(workspace.path) === root.key) || null
  }

  return {
    index,
    rootForPath,
    rootForEntry,
    workspaceForEntry,
    isWorkspaceRoot: (entry) => Boolean(rootForEntry(entry)),
  }
}

/** The two folder presentations; a workspace root is still a folder. */
export function folderGlyphKind(options) {
  return options && options.workspace ? WORKSPACE_FOLDER_KIND : NORMAL_FOLDER_KIND
}

/** Extra wrapper class (none for a normal yellow folder). */
export function folderGlyphClass(options) {
  return folderGlyphKind(options) === WORKSPACE_FOLDER_KIND ? 'fm-workspace-folder' : ''
}

/**
 * Stable DOM contract for both the file glyph and manager cards. Every folder
 * gets `data-fm-folder` + `data-fm-folder-kind`; only a workspace root gets
 * `data-fm-workspace-root` and the normalized path key.
 */
export function folderGlyphAttrs(options) {
  const kind = folderGlyphKind(options)
  const attrs = {
    'data-fm-folder': '1',
    'data-fm-folder-kind': kind,
  }
  if (kind === NORMAL_FOLDER_KIND) return attrs
  attrs['data-fm-workspace-root'] = '1'
  const pathKey = options && options.pathKey ? String(options.pathKey) : ''
  if (pathKey) attrs['data-fm-workspace-key'] = pathKey
  return attrs
}

/**
 * Folder SVG, one geometry, two paints via CSS:
 *   normal    -> yellow
 *   workspace -> blue
 * Grid cells keep the original-sized frame, shifted one unit left so the drawn
 * folder (x=3..19, centre 11) sits on the 24-unit viewBox centre instead of
 * leaning left. The compact list crops that frame so its 18px glyph reads at
 * row size.
 * `1em` is the compact metric; the grid context overrides it to 50px.
 */
export function folderGlyphSvg(h, options) {
  const workspace = folderGlyphKind(options) === WORKSPACE_FOLDER_KIND
  return h(
    'svg',
    {
      className: 'fm-folder-glyph' + (workspace ? ' fm-workspace-folder-glyph' : ''),
      viewBox: options && options.compact ? '2.75 4.75 16.5 14.5' : '-1 0 24 24',
      width: '1em',
      height: '1em',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    [
      h('path', {
        key: 'back',
        className: 'fm-folder-back',
        d: 'M2.75 6.8A1.8 1.8 0 0 1 4.55 5h4.3a1.6 1.6 0 0 1 1.18.52l1.15 1.24a1.1 1.1 0 0 0 .81.36h5.46a1.8 1.8 0 0 1 1.8 1.8v8.28a1.8 1.8 0 0 1-1.8 1.8H4.55a1.8 1.8 0 0 1-1.8-1.8z',
      }),
      h('path', {
        key: 'front',
        className: 'fm-folder-front',
        d: 'M2.75 9.45a1.55 1.55 0 0 1 1.55-1.55h13.4a1.55 1.55 0 0 1 1.55 1.55v7.75a1.8 1.8 0 0 1-1.8 1.8H4.55a1.8 1.8 0 0 1-1.8-1.8z',
      }),
    ],
  )
}

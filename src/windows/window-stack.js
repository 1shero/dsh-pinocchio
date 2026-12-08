// Pure window stacking-order helpers.
//
// Windows stay in stable creation order inside `state.windows` so React never
// moves `.fm-win` DOM nodes on focus changes (moving a DOM node silently resets
// `scrollTop`/`scrollLeft` on every scrollable descendant in Chromium). Visual
// stacking order is driven solely by per-window `zOrder` mapped to compact CSS
// `z-index` ranks (`1 .. N`).

/**
 * Return the highest-stacked window in `windows` (breaking ties by later array
 * index, matching legacy DOM-order semantics when `zOrder` is absent).
 * Skips minimized windows by default (`options.includeMinimized = false`).
 */
export function topStackedWindow(windows, options) {
  const list = Array.isArray(windows) ? windows : []
  const includeMinimized = Boolean(options && options.includeMinimized === true)
  let best = null
  let bestOrder = -Infinity
  let bestIndex = -1
  for (let index = 0; index < list.length; index += 1) {
    const win = list[index]
    if (!win || !win.id) continue
    if (!includeMinimized && win.minimized === true) continue
    const order = Number(win.zOrder) || 0
    if (order > bestOrder || (order === bestOrder && index > bestIndex)) {
      best = win
      bestOrder = order
      bestIndex = index
    }
  }
  return best
}

/**
 * Map each window id to a compact 1-based CSS `z-index` rank (`1 .. N`)
 * ordered by ascending `(zOrder, arrayIndex)`. Keeps window z-indices safely
 * below floating chrome (`.fm-ws` at 400, `.fm-marquee` at 600, menus at 9600+).
 */
export function computeWindowZIndices(windows) {
  const list = Array.isArray(windows) ? windows : []
  const indexed = []
  for (let index = 0; index < list.length; index += 1) {
    const win = list[index]
    if (!win || !win.id) continue
    indexed.push({ id: win.id, order: Number(win.zOrder) || 0, index })
  }
  indexed.sort((left, right) => left.order - right.order || left.index - right.index)
  const ranks = new Map()
  for (let rank = 0; rank < indexed.length; rank += 1) {
    ranks.set(indexed[rank].id, rank + 1)
  }
  return ranks
}

/**
 * Resolve the target window id to close on `Ctrl/Cmd+W`.
 * Only closes the currently focused window; never closes a background window
 * when focus is on the desktop or when extra modifiers (Shift/Alt) are held.
 */
export function resolveCloseWindowShortcut(event, state) {
  if (!event || !state) return null
  const meta = Boolean(event.ctrlKey || event.metaKey)
  if (!meta || event.shiftKey || event.altKey) return null
  if (String(event.key || '').toLowerCase() !== 'w') return null
  const focusId = state.focusId
  if (!focusId || focusId === 'desktop') return null
  const windows = Array.isArray(state.windows) ? state.windows : []
  const focused = windows.find((win) => win && win.id === focusId && win.minimized !== true)
  return focused ? focused.id : null
}

/**
 * Find the highest numeric suffix among `w<N>` window IDs across both
 * `state.windows` and `panelState.windows` so newly opened windows never
 * collide with restored window IDs after cold-start or manager-view restore.
 */
export function maxWindowSeq(windows, panelWindows) {
  let max = 0
  const scan = (id) => {
    const match = /^w(\d+)$/.exec(String(id || ''))
    if (!match) return
    const num = Number(match[1])
    if (Number.isFinite(num) && num > max) max = num
  }
  for (const win of Array.isArray(windows) ? windows : []) {
    if (win && win.id) scan(win.id)
  }
  if (panelWindows && typeof panelWindows === 'object') {
    for (const id of Object.keys(panelWindows)) scan(id)
  }
  return max
}

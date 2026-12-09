// AI reference chips: attaching files as @mentions and removing them.
import { guard } from '../core/errors.js'
import { aiOfWindow } from '../windows/window-ai.js'

/** Node-style mention text understood by the host prompt parser. */
export function referenceMention(item) {
  const path = String((item && item.path) || '')
  return '@"' + path + '"'
}

export function createReferences(deps) {
  const windowById = deps.windowById
  const patchWindowAi = deps.patchWindowAi
  const resetWindowAi = deps.resetWindowAi
  const baseName = deps.baseName
  const samePath =
    typeof deps.samePath === 'function'
      ? deps.samePath
      : (left, right) => String(left || '').toLowerCase() === String(right || '').toLowerCase()
  const isAiPanelVisible = typeof deps.isAiPanelVisible === 'function' ? deps.isAiPanelVisible : null
  const isNewSessionMode = typeof deps.isNewSessionMode === 'function' ? deps.isNewSessionMode : null
  const onReferencesChanged = typeof deps.onReferencesChanged === 'function' ? deps.onReferencesChanged : null

  /** Drop every reference and close the column only when panel isn't kept open. */
  function clear(id) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return
    const ai = aiOfWindow(win)
    const prevAuto = String(ai.autoFolderRef || '')
    patchWindowAi(
      id,
      Object.assign(
        { references: [], autoFolderRef: '' },
        prevAuto ? { dismissedAutoFolderRef: String(win.path || prevAuto) } : {},
      ),
    )
    if (onReferencesChanged) onReferencesChanged(id)
    if (!ai.sessionId && !(isAiPanelVisible && isAiPanelVisible(id)) && !(isNewSessionMode && isNewSessionMode(id))) {
      resetWindowAi(id)
    }
  }

  function add(id, paths) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return
    const existing = aiOfWindow(win).references || []
    const seen = new Set(existing.map((item) => item.path.toLowerCase()))
    const next = existing.slice()
    for (const path of paths || []) {
      if (!path || seen.has(String(path).toLowerCase())) continue
      seen.add(String(path).toLowerCase())
      next.push({ path: String(path), name: baseName(String(path)) })
    }
    if (next.length === existing.length) return
    patchWindowAi(id, { active: true, references: next })
    if (onReferencesChanged) onReferencesChanged(id)
  }

  function remove(id, path) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return
    const ai = aiOfWindow(win)
    const prevAuto = String(ai.autoFolderRef || '')
    const removingAuto = Boolean(prevAuto && samePath(prevAuto, path))
    const prevRefs = ai.references || []
    const next = prevRefs.filter((item) => item && !samePath(item.path, path))
    if (next.length === prevRefs.length && !removingAuto) return
    patchWindowAi(
      id,
      removingAuto
        ? { references: next, autoFolderRef: '', dismissedAutoFolderRef: String(win.path || path || '') }
        : { references: next },
    )
    if (onReferencesChanged) onReferencesChanged(id)
    if (
      next.length === 0 &&
      !ai.sessionId &&
      !(isAiPanelVisible && isAiPanelVisible(id)) &&
      !(isNewSessionMode && isNewSessionMode(id))
    ) {
      resetWindowAi(id)
    }
  }

  return {
    clear: (...args) => guard('ai.references.clear', () => clear(...args), undefined),
    add: (...args) => guard('ai.references.add', () => add(...args), undefined),
    remove: (...args) => guard('ai.references.remove', () => remove(...args), undefined),
  }
}

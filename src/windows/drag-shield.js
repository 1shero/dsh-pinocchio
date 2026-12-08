// The transparent full-viewport layer used during any drag.
//
// While it is up, every pointer hit stays inside this document. Without it,
// Chromium forwards input that lands on the embedded PDF reader to its guest
// view (even with pointer capture held), and the drag silently stops following
// the cursor. One instance per plugin panel: only one drag can be active.
export function createDragShield() {
  let node = null

  function show(cursor) {
    if (node) {
      if (typeof cursor === 'string') node.style.cursor = cursor
      return
    }
    node = document.createElement('div')
    node.className = 'fm-drag-shield'
    if (typeof cursor === 'string' && cursor) node.style.cursor = cursor
    document.body.appendChild(node)
  }

  function hide() {
    if (!node) return
    const current = node
    node = null
    if (current.parentNode) current.parentNode.removeChild(current)
  }

  function active() {
    return Boolean(node)
  }

  return { show, hide, active }
}

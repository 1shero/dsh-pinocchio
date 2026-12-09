// Splitter drags.
//
// Two kinds of dividers, one width engine (docs/wiki/window-panel-unit-fix.md §6):
//   * panel splitter: the two adjacent PANELS trade width, so their units move
//     with the panel (units keep flowing through the same shares);
//   * unit splitter inside the AI panel: the two adjacent UNITS trade width and
//     the panel total stays constant.
// Both respect the canonical minimums (AI 320/unit, files 280, preview 260) and
// commit a single canonical write on pointerup; the live drag only paints styles.
import { guard } from '../core/errors.js'
import { UNIT_MIN_WIDTH } from './panel-state.js'
import { fitUnitWidths, paintFixedWidth, panelSelector } from './panel-dom.js'

/**
 * @param {object} deps
 * @param {(id: string) => any} deps.windowById
 * @param {(id: string, patch: object) => void} deps.patchWindow
 * @param {{show: () => void, hide: () => void}} deps.shield
 * @param {object} deps.runtime canonical panel runtime
 * @param {object} deps.panelActions panel/window action service
 */
export function createSplitService(deps) {
  const windowById = deps.windowById
  const patchWindow = deps.patchWindow
  const shield = deps.shield
  const runtime = deps.runtime
  const panelActions = deps.panelActions

  function panelNode(frame, id) {
    const selector = panelSelector(id)
    return frame && selector ? frame.querySelector(selector) : null
  }

  function unitNode(frame, unitId) {
    if (!frame) return null
    const escaped = String(unitId).replace(/"/g, '\\"')
    return frame.querySelector('.fm-ai[data-panel-win-id="' + escaped + '"]')
  }

  /**
   * Resize every AI unit to fill `panelWidth` while the panel splitter is being
   * dragged. The panel is a canonical width, but React does not re-render until
   * pointerup; without this live fit the units stay at their old inline widths
   * and leave a blank strip inside the panel.
   */
  function paintAiUnits(frame, panelWidth, initialMeasured) {
    const nodes = frame ? Array.from(frame.querySelectorAll('.fm-ai[data-panel-win-id]')) : []
    if (nodes.length === 0) return
    const measured =
      Array.isArray(initialMeasured) && initialMeasured.length === nodes.length
        ? initialMeasured
        : nodes.map((node) => node.getBoundingClientRect().width)
    const widths = fitUnitWidths(measured, panelWidth)
    if (!widths) return
    nodes.forEach((node, index) => paintFixedWidth(node, widths[index]))
  }

  function startPanelSplit(event, winId, left, right) {
    guard('windows.split.panel', () => {
      if (!event || event.button !== 0) return
      const win = windowById(winId)
      if (!win) return
      event.preventDefault()
      event.stopPropagation()
      const layout = runtime.layoutOf(winId)
      if (!layout) return
      const frame = event.currentTarget.closest('.fm-win')
      const leftNode = panelNode(frame, left)
      const rightNode = panelNode(frame, right)
      if (!leftNode || !rightNode) return
      const startX = event.clientX
      const leftStart = leftNode.getBoundingClientRect().width
      const rightStart = rightNode.getBoundingClientRect().width
      const leftMin = layout.panelMin[left] || 0
      const rightMin = layout.panelMin[right] || 0
      const total = leftStart + rightStart
      const roundedTotal = Math.round(total)
      if (roundedTotal < leftMin + rightMin) return
      const aiUnitStarts =
        left === 'ai' || right === 'ai'
          ? Array.from(frame.querySelectorAll('.fm-ai[data-panel-win-id]')).map(
              (node) => node.getBoundingClientRect().width,
            )
          : null
      let finalLeft = Math.round(leftStart)
      let finalRight = Math.round(rightStart)

      const move = (moveEvent) => {
        const dx = moveEvent.clientX - startX
        // Positive moves the splitter right: the left panel grows and the
        // right panel shrinks, so the right minimum bounds it. Negative moves
        // shrink the left panel, bounded by the left minimum.
        const delta = Math.max(leftMin - leftStart, Math.min(rightStart - rightMin, dx))
        finalLeft = Math.max(leftMin, Math.min(roundedTotal - rightMin, Math.round(leftStart + delta)))
        finalRight = roundedTotal - finalLeft
        if (left === 'files') {
          // The flexible file panel takes the remainder automatically; only the
          // fixed neighbour carries an explicit width.
          paintFixedWidth(rightNode, finalRight)
        } else if (right === 'files') {
          paintFixedWidth(leftNode, finalLeft)
        } else {
          paintFixedWidth(leftNode, finalLeft)
          paintFixedWidth(rightNode, finalRight)
        }
        if (left === 'ai') paintAiUnits(frame, finalLeft, aiUnitStarts)
        if (right === 'ai') paintAiUnits(frame, finalRight, aiUnitStarts)
      }

      const up = () => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', up)
        window.removeEventListener('blur', up)
        shield.hide()
        const result = panelActions.commitPanelSplit(winId, left, right, finalLeft, finalRight)
        const syncLeft = result ? result.leftWidth : Math.round(leftStart)
        const syncRight = result ? result.rightWidth : Math.round(rightStart)
        if (left === 'files') {
          paintFixedWidth(rightNode, syncRight)
        } else if (right === 'files') {
          paintFixedWidth(leftNode, syncLeft)
        } else {
          paintFixedWidth(leftNode, syncLeft)
          paintFixedWidth(rightNode, syncRight)
        }
        if (left === 'ai') paintAiUnits(frame, syncLeft, aiUnitStarts)
        if (right === 'ai') paintAiUnits(frame, syncRight, aiUnitStarts)
      }

      shield.show('col-resize')
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
      window.addEventListener('pointercancel', up)
      window.addEventListener('blur', up)
    })
  }

  /** Splitter between two AI units inside one window: trade width in-panel. */
  function startUnitSplit(event, winId, leftUnitId, rightUnitId) {
    guard('windows.split.unit', () => {
      if (!event || event.button !== 0) return
      const win = windowById(winId)
      if (!win) return
      event.preventDefault()
      event.stopPropagation()
      const layout = runtime.layoutOf(winId)
      if (!layout) return
      const leftIndex = layout.aiUnits.findIndex((unit) => unit.id === leftUnitId)
      const rightIndex = layout.aiUnits.findIndex((unit) => unit.id === rightUnitId)
      if (leftIndex < 0 || rightIndex !== leftIndex + 1) return
      const frame = event.currentTarget.closest('.fm-win')
      const leftNode = unitNode(frame, leftUnitId)
      const rightNode = unitNode(frame, rightUnitId)
      if (!leftNode || !rightNode) return
      const startX = event.clientX
      const leftStart = leftNode.getBoundingClientRect().width
      const rightStart = rightNode.getBoundingClientRect().width
      const min = UNIT_MIN_WIDTH.ai
      const total = leftStart + rightStart
      const roundedTotal = Math.round(total)
      if (roundedTotal < min * 2) return
      let finalLeft = Math.round(leftStart)

      const move = (moveEvent) => {
        const dx = moveEvent.clientX - startX
        const delta = Math.max(min - leftStart, Math.min(rightStart - min, dx))
        finalLeft = Math.max(min, Math.min(roundedTotal - min, Math.round(leftStart + delta)))
        const finalRight = roundedTotal - finalLeft
        paintFixedWidth(leftNode, finalLeft)
        paintFixedWidth(rightNode, finalRight)
      }

      const up = () => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', up)
        window.removeEventListener('blur', up)
        shield.hide()
        const result = panelActions.commitUnitSplit(winId, leftUnitId, rightUnitId, finalLeft)
        const syncLeft = result ? result.leftWidth : Math.round(leftStart)
        const syncRight = result ? result.rightWidth : Math.round(rightStart)
        paintFixedWidth(leftNode, syncLeft)
        paintFixedWidth(rightNode, syncRight)
      }

      shield.show('col-resize')
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
      window.addEventListener('pointercancel', up)
      window.addEventListener('blur', up)
    })
  }

  startPanelSplit.startPanelSplit = startPanelSplit
  startPanelSplit.startUnitSplit = startUnitSplit
  return startPanelSplit
}

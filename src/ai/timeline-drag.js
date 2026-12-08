/**
 * Timeline in-flow magnetic bookmark divider drag & FLIP animation engine
 * (`src/ai/timeline-drag.js`).
 * Layer 2 (`ai`): zero module-level mutable state.
 *
 * Responsibilities:
 * - Untransformed layout coordinate measurement inside `.fm-ed-track`;
 * - WAAPI FLIP capture & playback for `[data-flip-id]` timeline rows/dividers
 *   (honoring `isReducedMotionActive()` from `collapse-anchor.js`);
 * - Pointer-driven magnetic seam dragging (`±3px` micro-tug + boundary crossing)
 *   paired with `deps.shield.show('ns-resize')` / `deps.shield.hide()` on
 *   `pointerup` / `pointercancel` / `blur` / teardown (`pitfalls.md #18`).
 */
import { isReducedMotionActive } from './collapse-anchor.js'
import { moveDraftBoundary, moveDraftLastClosedBoundary } from './phase-editor.js'

export function getTimelineTrackEl(listEl) {
  return listEl && typeof listEl.querySelector === 'function' ? listEl.querySelector('.fm-ed-track') || listEl : null
}

/** Untransformed layout top relative to `.fm-ed-track` (immune to CSS/WAAPI transforms during drag & FLIP). */
export function getLayoutTopInTrack(el, track) {
  if (!el || !track) return 0
  if (el.offsetHeight > 0 && track.offsetHeight > 0) {
    let y = 0
    let cur = el
    while (cur && cur !== track) {
      y += cur.offsetTop || 0
      cur = cur.offsetParent
      if (cur && cur !== track && typeof track.contains === 'function' && !track.contains(cur)) {
        return el.getBoundingClientRect().top - track.getBoundingClientRect().top
      }
    }
    return y
  }
  return el.getBoundingClientRect().top - track.getBoundingClientRect().top
}

/** Snapshot top offsets for `[data-flip-id]` nodes prior to a draft mutation. */
export function captureTimelineFlipRects(listEl) {
  if (isReducedMotionActive()) return null
  const track = getTimelineTrackEl(listEl)
  if (!track || typeof track.querySelectorAll !== 'function') return null
  const tr = typeof track.getBoundingClientRect === 'function' ? track.getBoundingClientRect() : null
  const useRect = Boolean(tr && tr.height > 0)
  const map = new Map()
  track.querySelectorAll('[data-flip-id]').forEach((el) => {
    map.set(
      el.getAttribute('data-flip-id'),
      useRect ? el.getBoundingClientRect().top - tr.top : getLayoutTopInTrack(el, track),
    )
  })
  return map
}

/** Play WAAPI FLIP transition on `[data-flip-id]` nodes from a prior snapshot. */
export function playTimelineFlipAnimation(listEl, beforeMap) {
  const track = getTimelineTrackEl(listEl)
  if (!beforeMap || !track || typeof track.querySelectorAll !== 'function') return
  if (isReducedMotionActive()) return
  const tr = typeof track.getBoundingClientRect === 'function' ? track.getBoundingClientRect() : null
  const useRect = Boolean(tr && tr.height > 0)
  track.querySelectorAll('[data-flip-id]').forEach((el) => {
    if (typeof el.animate !== 'function') return
    if (typeof el.getAnimations === 'function') {
      el.getAnimations().forEach((anim) => anim.cancel())
    }
    const id = el.getAttribute('data-flip-id')
    const prevTop = beforeMap.get(id)
    if (prevTop === undefined) {
      el.animate(
        [
          { opacity: 0, transform: 'translateY(-8px) scale(.98)' },
          { opacity: 1, transform: 'translateY(0) scale(1)' },
        ],
        { duration: 280, easing: 'cubic-bezier(.32,.72,0,1)' },
      )
      return
    }
    const nextTop = useRect ? el.getBoundingClientRect().top - tr.top : getLayoutTopInTrack(el, track)
    const dy = prevTop - nextTop
    if (Math.abs(dy) < 1) return
    el.animate([{ transform: `translateY(${dy.toFixed(1)}px)` }, { transform: 'translateY(0)' }], {
      duration: 280,
      easing: 'cubic-bezier(.32,.72,0,1)',
    })
  })
}

/**
 * Create a pointer-down handler for in-flow magnetic timeline divider dragging.
 * Pairs `shield.show('ns-resize')` with `shield.hide()` across every exit path
 * so dragging past an adjacent embedded PDF viewer never drops pointer input.
 */
export function createTimelineDividerDragger({
  listRef,
  editDraftRef,
  undoStackRef,
  dragStateRef,
  dragCleanupRef,
  dragLayoutSyncedRef,
  shield = null,
  cloneEditDraft,
  setCrossedTurn,
  setDraggingDividerKey,
  setUndoStack,
  applyDraftChange,
}) {
  return function startPointerDividerDrag(event, cutIdx, isTailCut, { editMode, totalTurns }) {
    if (!editMode || !editDraftRef.current || typeof window === 'undefined' || typeof document === 'undefined') return
    if (event && event.target && typeof event.target.closest === 'function' && event.target.closest('button')) return
    if (event && typeof event.preventDefault === 'function') event.preventDefault()

    const cur0 = editDraftRef.current
    const a0 = isTailCut ? cur0.phases[cur0.phases.length - 1] : cur0.phases[cutIdx]
    const b0 = isTailCut ? null : cur0.phases[cutIdx + 1]
    if (!a0 || a0.loaded === false) return
    if (!isTailCut && (!b0 || b0.loaded === false)) return

    if (typeof dragCleanupRef.current === 'function') dragCleanupRef.current()

    const origSnapshot = cloneEditDraft(cur0)
    let anchorY = event ? event.clientY : 0
    let movedAny = false
    const idx = isTailCut ? cur0.phases.length - 1 : cutIdx
    const divKey = isTailCut ? 'tail' : String(idx)
    dragStateRef.current = { idx, isTailCut }
    dragLayoutSyncedRef.current = true
    setDraggingDividerKey(divKey)
    document.body.classList.add('fm-ed-dragging')
    if (shield && typeof shield.show === 'function') shield.show('ns-resize')

    const findDividerEl = () => {
      const root = listRef.current
      if (!root || typeof root.querySelector !== 'function') return null
      return root.querySelector(
        isTailCut ? '.fm-ed-divider[data-tail-cut="1"]' : `.fm-ed-divider[data-divider-idx="${idx}"]`,
      )
    }

    const applyMicroTug = (clientY) => {
      const el = findDividerEl()
      if (!el) return
      const tug = Math.max(-3, Math.min(3, (clientY - anchorY) * 0.14))
      el.style.transform = `translateY(${tug.toFixed(1)}px)`
    }
    applyMicroTug(anchorY)

    const onMove = (moveEv) => {
      const curDraft = editDraftRef.current
      const track = getTimelineTrackEl(listRef.current)
      if (!curDraft || !track) return
      const curPh = curDraft.phases[idx]
      const nextPh = isTailCut ? null : curDraft.phases[idx + 1]
      if (!curPh) return
      applyMicroTug(moveEv.clientY)
      if (!dragLayoutSyncedRef.current) return

      const trackTop = track.getBoundingClientRect().top
      const pointerY = moveEv.clientY - trackTop

      if (curPh.endTurn > curPh.startTurn) {
        const aboveRow =
          track.querySelector(`[data-ed-phase="${curPh.phaseId}"] .fm-ed-turn-row[data-turn="${curPh.endTurn}"]`) ||
          track.querySelector(`.fm-ed-turn-row[data-turn="${curPh.endTurn}"]`)
        if (aboveRow) {
          const top = getLayoutTopInTrack(aboveRow, track)
          const hgt = aboveRow.offsetHeight || aboveRow.getBoundingClientRect().height || 32
          if (pointerY < top + hgt * 0.45) {
            const target = curPh.endTurn - 1
            dragLayoutSyncedRef.current = false
            setCrossedTurn(curPh.endTurn)
            applyDraftChange(
              (prev) =>
                isTailCut
                  ? moveDraftLastClosedBoundary(prev, target, totalTurns)
                  : moveDraftBoundary(prev, idx, target),
              { pushUndo: false },
            )
            movedAny = true
            anchorY = moveEv.clientY
            return
          }
        }
      }

      const maxTurn = nextPh ? nextPh.endTurn - 1 : totalTurns
      const belowTurn = curPh.endTurn + 1
      if (belowTurn <= maxTurn) {
        const belowScope = nextPh ? `[data-ed-phase="${nextPh.phaseId}"]` : '[data-ed-ongoing="true"]'
        const belowRow =
          track.querySelector(`${belowScope} .fm-ed-turn-row[data-turn="${belowTurn}"]`) ||
          track.querySelector(`.fm-ed-turn-row[data-turn="${belowTurn}"]`)
        if (belowRow) {
          const top = getLayoutTopInTrack(belowRow, track)
          const hgt = belowRow.offsetHeight || belowRow.getBoundingClientRect().height || 32
          if (pointerY > top + hgt * 0.55) {
            dragLayoutSyncedRef.current = false
            setCrossedTurn(belowTurn)
            applyDraftChange(
              (prev) =>
                isTailCut
                  ? moveDraftLastClosedBoundary(prev, belowTurn, totalTurns)
                  : moveDraftBoundary(prev, idx, belowTurn),
              { pushUndo: false },
            )
            movedAny = true
            anchorY = moveEv.clientY
          }
        }
      }
    }

    let cleaned = false
    const cleanupDrag = ({ commitUndo = false } = {}) => {
      if (cleaned) return
      cleaned = true
      dragCleanupRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', onUp)
      document.body.classList.remove('fm-ed-dragging')
      if (shield && typeof shield.hide === 'function') shield.hide()
      const el = findDividerEl()
      if (el) el.style.transform = ''
      if (commitUndo && movedAny) {
        const nextStack = undoStackRef.current.concat([origSnapshot])
        undoStackRef.current = nextStack
        setUndoStack(nextStack)
      }
      setCrossedTurn(0)
      setDraggingDividerKey(null)
      dragLayoutSyncedRef.current = true
      dragStateRef.current = null
    }
    const onUp = () => cleanupDrag({ commitUndo: true })
    dragCleanupRef.current = () => cleanupDrag({ commitUndo: false })

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', onUp)
  }
}

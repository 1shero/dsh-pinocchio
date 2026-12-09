// RDR2 8-Sector Shift-Latched Radial Weapon Wheel for Toaster v4.
// - ONLY activates on a fresh post-dragstart `Shift` rising edge during an active file drag.
// - Strictly NO non-drag Space shortcut.
// - Fixed global order (NEVER reorders by extension; incompatible cards dim in-place).
// - Suspends `drag.js` auto-scroll & folder highlight while latched; scroll wheel pages >8 cards;
//   releasing in center deadzone (<56px) or pressing Esc cancels cleanly without enqueuing.
// Zero module-level mutable state.
import { renderToasterGlyph } from './icons.js'
import { cardMatchesExtensions, hexToRgba, toasterAccentInk } from './state.js'

export const WHEEL_RADIUS = 198
export const WHEEL_DEADZONE = 56
export const WHEEL_PAGE_SIZE = 8

/**
 * Map a pointer offset `(dx, dy)` relative to wheel center to a sector index `0..count-1`
 * clockwise starting at 12 o'clock, or `-1` when inside the center cancel deadzone.
 */
export function computeWheelSector(dx, dy, innerRadius = WHEEL_DEADZONE, count = WHEEL_PAGE_SIZE) {
  const dist = Math.hypot(Number(dx) || 0, Number(dy) || 0)
  if (dist < innerRadius) return -1
  const n = Math.max(1, Math.floor(Number(count) || WHEEL_PAGE_SIZE))
  const step = 360 / n
  let deg = (Math.atan2(Number(dy) || 0, Number(dx) || 0) * 180) / Math.PI + 90
  if (deg < 0) deg += 360
  return Math.floor(((deg + step / 2) % 360) / step) % n
}

/** Clamp wheel center so the 396x396 radial overlay is never clipped off-screen. */
export function clampWheelCenter(x, y, vw, vh, radius = WHEEL_RADIUS, pad = 16) {
  const margin = (Number(radius) || WHEEL_RADIUS) + (Number(pad) || 0)
  const width = Math.max(margin * 2, Number(vw) || 1280)
  const height = Math.max(margin * 2, Number(vh) || 720)
  return {
    x: Math.max(margin, Math.min(Number(x) || 0, width - margin)),
    y: Math.max(margin, Math.min(Number(y) || 0, height - margin)),
  }
}

/**
 * Slice eligible file-mode cards for `page`, strictly preserving global `order`
 * (NEVER reorders by file extension so muscle memory stays locked).
 */
export function sliceWheelPage(cards, page = 0, pageSize = WHEEL_PAGE_SIZE) {
  const size = Math.max(1, Math.floor(Number(pageSize) || WHEEL_PAGE_SIZE))
  const eligible = (Array.isArray(cards) ? cards : [])
    .filter((c) => c && !c.archived && c.inputMode !== 'event')
    .slice()
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
  const totalPages = Math.max(1, Math.ceil(eligible.length / size))
  const rawPage = Math.floor(Number(page) || 0)
  const normPage = ((rawPage % totalPages) + totalPages) % totalPages
  return {
    items: eligible.slice(normPage * size, normPage * size + size),
    page: normPage,
    totalPages,
  }
}

/**
 * Guard Shift rising-edge latch during active file drag:
 * - If Shift was already held at `dragstart` (e.g., Shift-click range select), do NOT latch
 *   until Shift is released (`nextHadShiftAtStart: false`) and pressed fresh.
 */
export function shouldLatchWheelOnDragOver({ isFileDrag, wheelActive, hadShiftAtStart, shiftKey }) {
  const heldStart = Boolean(hadShiftAtStart)
  const shifted = Boolean(shiftKey)
  if (!isFileDrag || wheelActive) {
    return { latch: false, nextHadShiftAtStart: shifted ? heldStart : false }
  }
  if (heldStart) {
    return { latch: false, nextHadShiftAtStart: shifted }
  }
  if (shifted) {
    return { latch: true, nextHadShiftAtStart: false }
  }
  return { latch: false, nextHadShiftAtStart: false }
}

function polarToXY(cx, cy, r, deg) {
  const rad = (deg * Math.PI) / 180
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) }
}

function sectorPath(cx, cy, rIn, rOut, a1, a2) {
  const p1 = polarToXY(cx, cy, rOut, a1)
  const p2 = polarToXY(cx, cy, rOut, a2)
  const p3 = polarToXY(cx, cy, rIn, a2)
  const p4 = polarToXY(cx, cy, rIn, a1)
  return `M ${p1.x} ${p1.y} A ${rOut} ${rOut} 0 0 1 ${p2.x} ${p2.y} L ${p3.x} ${p3.y} A ${rIn} ${rIn} 0 0 0 ${p4.x} ${p4.y} Z`
}

export function createToasterWheel(deps) {
  const h = deps.h
  const React = deps.React
  const getState = deps.getState
  const drag = deps.drag
  const toasterClient = deps.toasterClient
  const focusedWindow = typeof deps.focusedWindow === 'function' ? deps.focusedWindow : () => null

  function ToasterWheel(props) {
    const enabled = Boolean(props && props.enabled)
    const [wheel, setWheel] = React.useState(() => ({
      active: false,
      x: 400,
      y: 300,
      page: 0,
      hoverIdx: -1,
    }))

    const wheelRef = React.useRef(wheel)
    wheelRef.current = wheel
    const initialHadShift = Boolean(
      drag && !drag.isEmpty() && typeof drag.hadShiftAtStart === 'function' && drag.hadShiftAtStart(),
    )
    const hadShiftRef = React.useRef(initialHadShift)
    const initialCursor = drag && typeof drag.getLastClientPos === 'function' ? drag.getLastClientPos() : null
    const lastCursorRef = React.useRef(
      initialCursor ? { x: initialCursor.x, y: initialCursor.y, valid: true } : { x: 400, y: 300, valid: false },
    )

    function isActiveFileDrag() {
      if (!enabled || !drag) return false
      if (drag.isEmpty()) return false
      if (typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) return false
      return true
    }

    function closeWheel() {
      if (wheelRef.current.active) {
        const next = { active: false, x: wheelRef.current.x, y: wheelRef.current.y, page: 0, hoverIdx: -1 }
        wheelRef.current = next
        setWheel(next)
      }
      if (drag && typeof drag.setWheelLatched === 'function') {
        drag.setWheelLatched(false)
      }
    }

    function openWheelAt(clientX, clientY) {
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' ? window.innerHeight : 720
      const center = clampWheelCenter(clientX, clientY, vw, vh)
      const next = { active: true, x: center.x, y: center.y, page: 0, hoverIdx: -1 }
      wheelRef.current = next
      setWheel(next)
      if (drag && typeof drag.setWheelLatched === 'function') {
        drag.setWheelLatched(true)
      }
    }

    React.useEffect(() => {
      if (!enabled || typeof document === 'undefined') return undefined

      // Sync shift-at-start immediately in case the toaster chunk mounted mid-first-drag.
      hadShiftRef.current = Boolean(
        drag && !drag.isEmpty() && typeof drag.hadShiftAtStart === 'function' && drag.hadShiftAtStart(),
      )

      const unsubDrag =
        drag && typeof drag.subscribe === 'function'
          ? drag.subscribe((active) => {
              if (active) {
                hadShiftRef.current = Boolean(drag.hadShiftAtStart && drag.hadShiftAtStart())
              } else {
                hadShiftRef.current = false
                closeWheel()
              }
            })
          : () => {}

      const onPointerMove = (event) => {
        if (!event) return
        if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY) && (event.clientX || event.clientY)) {
          lastCursorRef.current = { x: event.clientX, y: event.clientY, valid: true }
        }
      }

      const onDragEnter = (event) => {
        if (!event) return
        if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY) && (event.clientX || event.clientY)) {
          lastCursorRef.current = { x: event.clientX, y: event.clientY, valid: true }
        }
        if (wheelRef.current.active) {
          event.preventDefault()
          event.stopPropagation()
        }
      }

      const onDragOver = (event) => {
        if (!event) return
        if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY) && (event.clientX || event.clientY)) {
          lastCursorRef.current = { x: event.clientX, y: event.clientY, valid: true }
        }
        const fileDrag = isActiveFileDrag()
        if (!fileDrag) {
          if (wheelRef.current.active) closeWheel()
          return
        }
        if (!wheelRef.current.active) {
          const check = shouldLatchWheelOnDragOver({
            isFileDrag: true,
            wheelActive: false,
            hadShiftAtStart: hadShiftRef.current,
            shiftKey: Boolean(event.shiftKey),
          })
          hadShiftRef.current = check.nextHadShiftAtStart
          if (!check.latch) return
          const st = getState()
          const cards = (st && st.toaster && (st.toaster.toasters || st.toaster.instances)) || []
          const pageInfo = sliceWheelPage(cards, 0, WHEEL_PAGE_SIZE)
          if (pageInfo.items.length === 0) return
          event.preventDefault()
          event.stopPropagation()
          openWheelAt(lastCursorRef.current.x, lastCursorRef.current.y)
          return
        }

        // Wheel is latched: capture dragover so folders/windows underneath don't react
        event.preventDefault()
        event.stopPropagation()
        const cur = wheelRef.current
        const sector = computeWheelSector(event.clientX - cur.x, event.clientY - cur.y)
        const st = getState()
        const cards = (st && st.toaster && (st.toaster.toasters || st.toaster.instances)) || []
        const { items } = sliceWheelPage(cards, cur.page, WHEEL_PAGE_SIZE)
        const target = sector >= 0 ? items[sector] || null : null
        const paths = drag.getSelection()
        const compatible = Boolean(target && cardMatchesExtensions(target, paths))
        if (event.dataTransfer) {
          event.dataTransfer.dropEffect = compatible ? 'copy' : 'none'
        }
        if (sector !== cur.hoverIdx) {
          const next = Object.assign({}, cur, { hoverIdx: sector })
          wheelRef.current = next
          setWheel(next)
        }
      }

      const onKeyDown = (event) => {
        if (!event) return
        if (event.key === 'Escape' && wheelRef.current.active) {
          event.preventDefault()
          event.stopPropagation()
          if (event.shiftKey) hadShiftRef.current = true
          closeWheel()
          return
        }
        if (event.key === 'Shift' && !wheelRef.current.active && isActiveFileDrag()) {
          if (!lastCursorRef.current.valid && drag && typeof drag.getLastClientPos === 'function') {
            const p = drag.getLastClientPos()
            if (p) lastCursorRef.current = { x: p.x, y: p.y, valid: true }
          }
          if (!lastCursorRef.current.valid) return
          const check = shouldLatchWheelOnDragOver({
            isFileDrag: true,
            wheelActive: false,
            hadShiftAtStart: hadShiftRef.current,
            shiftKey: true,
          })
          hadShiftRef.current = check.nextHadShiftAtStart
          if (!check.latch) return
          const st = getState()
          const cards = (st && st.toaster && (st.toaster.toasters || st.toaster.instances)) || []
          const pageInfo = sliceWheelPage(cards, 0, WHEEL_PAGE_SIZE)
          if (pageInfo.items.length === 0) return
          openWheelAt(lastCursorRef.current.x, lastCursorRef.current.y)
        }
      }

      const onKeyUp = (event) => {
        if (event && event.key === 'Shift' && hadShiftRef.current) {
          hadShiftRef.current = false
        }
      }

      const onWheel = (event) => {
        if (!wheelRef.current.active || !event) return
        event.preventDefault()
        event.stopPropagation()
        const st = getState()
        const cards = (st && st.toaster && (st.toaster.toasters || st.toaster.instances)) || []
        const cur = wheelRef.current
        const delta = event.deltaY > 0 ? 1 : event.deltaY < 0 ? -1 : 0
        if (!delta) return
        const nextSlice = sliceWheelPage(cards, cur.page + delta, WHEEL_PAGE_SIZE)
        if (nextSlice.page !== cur.page) {
          const next = Object.assign({}, cur, { page: nextSlice.page })
          wheelRef.current = next
          setWheel(next)
        }
      }

      const onDrop = (event) => {
        if (!wheelRef.current.active) return
        event.preventDefault()
        event.stopPropagation()
        const cur = wheelRef.current
        const st = getState()
        const cards = (st && st.toaster && (st.toaster.toasters || st.toaster.instances)) || []
        const { items } = sliceWheelPage(cards, cur.page, WHEEL_PAGE_SIZE)
        const hasDropCoords =
          Number.isFinite(event.clientX) && Number.isFinite(event.clientY) && (event.clientX || event.clientY)
        const sectorIdx = hasDropCoords
          ? computeWheelSector(event.clientX - cur.x, event.clientY - cur.y)
          : cur.hoverIdx
        const resolvedIdx = sectorIdx >= 0 ? sectorIdx : cur.hoverIdx
        const target = resolvedIdx >= 0 ? items[resolvedIdx] || null : null
        const paths = drag && !drag.isEmpty() ? drag.getSelection().slice() : []
        closeWheel()
        if (drag && typeof drag.reset === 'function') drag.reset()
        else {
          if (drag && typeof drag.hideTip === 'function') drag.hideTip()
          if (drag && typeof drag.hideBadge === 'function') drag.hideBadge()
        }
        if (target && paths.length > 0 && cardMatchesExtensions(target, paths) && toasterClient) {
          toasterClient.handleDropOnToaster(target.id, paths, focusedWindow())
        }
      }

      const onDragEnd = () => {
        hadShiftRef.current = false
        closeWheel()
      }

      document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true })
      document.addEventListener('dragenter', onDragEnter, true)
      document.addEventListener('dragover', onDragOver, true)
      document.addEventListener('keydown', onKeyDown, true)
      document.addEventListener('keyup', onKeyUp, true)
      document.addEventListener('wheel', onWheel, { capture: true, passive: false })
      document.addEventListener('drop', onDrop, true)
      document.addEventListener('dragend', onDragEnd, true)
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('blur', onDragEnd)
      }
      return () => {
        unsubDrag()
        document.removeEventListener('pointermove', onPointerMove, true)
        document.removeEventListener('dragenter', onDragEnter, true)
        document.removeEventListener('dragover', onDragOver, true)
        document.removeEventListener('keydown', onKeyDown, true)
        document.removeEventListener('keyup', onKeyUp, true)
        document.removeEventListener('wheel', onWheel, true)
        document.removeEventListener('drop', onDrop, true)
        document.removeEventListener('dragend', onDragEnd, true)
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('blur', onDragEnd)
        }
        if (drag && typeof drag.setWheelLatched === 'function') drag.setWheelLatched(false)
      }
    }, [enabled])

    if (!enabled || !wheel.active) return null

    const state = getState()
    const isLight = Boolean(state && state.effectiveAppearance === 'light')
    const cards = (state && state.toaster && (state.toaster.toasters || state.toaster.instances)) || []
    const { items, page, totalPages } = sliceWheelPage(cards, wheel.page, WHEEL_PAGE_SIZE)
    const paths = drag && !drag.isEmpty() ? drag.getSelection() : []
    const cx = WHEEL_RADIUS
    const cy = WHEEL_RADIUS
    const rIn = 66
    const rOut = 186
    const hovered = wheel.hoverIdx >= 0 ? items[wheel.hoverIdx] || null : null
    const hoveredMatch = hovered ? cardMatchesExtensions(hovered, paths) : false
    const hoveredExts =
      hovered && hovered.fileFilter && Array.isArray(hovered.fileFilter.extensions) ? hovered.fileFilter.extensions : []

    const sectorPaths = []
    const sectorLabels = []
    for (let i = 0; i < WHEEL_PAGE_SIZE; i += 1) {
      const card = items[i] || null
      const centerDeg = -90 + i * 45
      const active = Boolean(card && wheel.hoverIdx === i)
      const matched = card ? cardMatchesExtensions(card, paths) : false
      const color = (card && card.color) || '#f59e0b'
      const fill = !card
        ? isLight
          ? 'rgba(15,23,42,0.05)'
          : 'rgba(128,128,128,0.08)'
        : active
          ? hexToRgba(color, matched ? (isLight ? 0.34 : 0.44) : 0.16)
          : hexToRgba(color, matched ? (isLight ? 0.15 : 0.18) : 0.06)
      const stroke = isLight
        ? active
          ? 'rgba(15,23,42,0.58)'
          : 'rgba(15,23,42,0.16)'
        : active
          ? 'rgba(255,255,255,0.78)'
          : 'rgba(255,255,255,0.16)'
      sectorPaths.push(
        h('path', {
          key: 'sec-' + i,
          d: sectorPath(cx, cy, rIn, active ? rOut + 8 : rOut, centerDeg - 21.2, centerDeg + 21.2),
          fill,
          stroke,
          strokeWidth: active ? 2 : 1,
        }),
      )
      if (card) {
        const pos = polarToXY(cx, cy, 128, centerDeg)
        sectorLabels.push(
          h(
            'div',
            {
              key: 'lbl-' + card.id,
              className: 'fm-toaster-wheel-slot' + (matched ? '' : ' is-dimmed'),
              style: { left: pos.x + 'px', top: pos.y + 'px' },
            },
            h(
              'div',
              {
                className: 'fm-toaster-wheel-slot-ico',
                style: { color: toasterAccentInk(color, isLight) },
              },
              renderToasterGlyph(h, card.icon, { size: 18 }),
            ),
            h('div', { className: 'fm-toaster-wheel-slot-name' }, card.name),
          ),
        )
      }
    }

    return h(
      'div',
      {
        className: 'fm-toaster-wheel-overlay',
        'data-fm-toaster-wheel': '1',
      },
      h('div', { className: 'fm-toaster-wheel-backdrop' }),
      h(
        'div',
        {
          className: 'fm-toaster-wheel-anchor',
          style: { left: wheel.x + 'px', top: wheel.y + 'px' },
        },
        h(
          'svg',
          {
            className: 'fm-toaster-wheel-svg',
            viewBox: `0 0 ${WHEEL_RADIUS * 2} ${WHEEL_RADIUS * 2}`,
            width: WHEEL_RADIUS * 2,
            height: WHEEL_RADIUS * 2,
          },
          sectorPaths,
        ),
        h('div', { className: 'fm-toaster-wheel-labels' }, sectorLabels),
        h(
          'div',
          { className: 'fm-toaster-wheel-hud' },
          hovered
            ? [
                h(
                  'div',
                  {
                    key: 'i',
                    className: 'fm-toaster-wheel-hud-ico',
                    style: { color: toasterAccentInk(hovered.color || '#f59e0b', isLight) },
                  },
                  renderToasterGlyph(h, hovered.icon, { size: 22 }),
                ),
                h('div', { key: 'n', className: 'fm-toaster-wheel-hud-title' }, hovered.name),
                h(
                  'div',
                  { key: 'm', className: 'fm-toaster-wheel-hud-sub' + (hoveredMatch ? '' : ' is-err') },
                  hoveredMatch
                    ? `松手投入 → ${hovered.name}`
                    : `仅限 ${hoveredExts.length > 0 ? hoveredExts.join(' ') : '匹配格式'}`,
                ),
              ]
            : [
                h('div', { key: 't', className: 'fm-toaster-wheel-hud-title' }, '固定方位武器轮'),
                h('div', { key: 's', className: 'fm-toaster-wheel-hud-sub' }, '松手回中心或 Esc 取消'),
                totalPages > 1
                  ? h('div', { key: 'p', className: 'fm-toaster-wheel-hud-pill' }, `滚轮翻页 ${page + 1}/${totalPages}`)
                  : h('div', { key: 'p', className: 'fm-toaster-wheel-hud-pill' }, `${paths.length} 项待投料`),
              ],
        ),
      ),
    )
  }

  return { ToasterWheel }
}

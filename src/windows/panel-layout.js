// Centralized, pure geometry & layout solver for file-manager windows and panels.
//
// This module owns ALL panel sizing constants and pure layout/resize/toggle math:
//   - Canonical panel ids, minimums, comfort widths and chrome minimums;
//   - `distributeProportionally` / `computePanelRatioWidths`: water-filling allocation;
//   - `solvePanelWidths`: single source of truth for rendered panel widths;
//   - `solveEdgeResize` / `solveCornerResize`: window edge & corner drag math;
//   - `planPanelToggle` / `planWindowGrowthForPanels`: unified show/hide & growth
//     planning (inward slack absorption, outward directional growth, canvas
//     clamping, proportional compression without clobbering `preferredWidth`,
//     and reversible closing).
//
// Layer 2 module: imports ONLY from `../core/settings-schema.js`. Zero DOM access
// and zero module-level mutable state.

import { AI_MAX_CONCURRENT_UNITS } from '../core/settings-schema.js'

/** Panels contained in one window, in canonical order. */
export const PANEL_IDS = Object.freeze(['ai', 'files', 'preview'])

/** Per-unit hard minimum widths (never squeezed below). */
export const UNIT_MIN_WIDTH = Object.freeze({ ai: 320, files: 280, preview: 260 })

/**
 * Comfortable multi-panel default / target widths:
 *   - files: 4 grid folders/row (4*80 + 3*10 + 60 = 410px) + 10px scrollbar reserve = 420px
 *   - ai: 420px per unit (matches files)
 *   - preview: PEP 8 79 half-width monospace chars (~565px) + 36px body chrome + 9px reserve = 610px
 */
export const PANEL_COMFORT_WIDTH = Object.freeze({ ai: 420, files: 420, preview: 610 })

/** Width of one divider between two AI units inside the AI panel. */
export const UNIT_SPLITTER = 5

/** Width of one divider between two visible panels. */
export const PANEL_SPLITTER = 4

/** Default ceiling of visible AI units per workspace. */
export const MAX_AI_UNITS = AI_MAX_CONCURRENT_UNITS.default
export const MAX_AI_UNITS_LIMIT = AI_MAX_CONCURRENT_UNITS.max
export const MIN_AI_UNITS_LIMIT = AI_MAX_CONCURRENT_UNITS.min

/** Window chrome minimums. */
export const WINDOW_MIN = Object.freeze({ w: 360, h: 220 })

/** Default size of a newly opened / independent window. */
export const DEFAULT_WINDOW_SIZE = Object.freeze({ w: 760, h: 500 })

function text(value) {
  return value === undefined || value === null ? '' : String(value)
}

function toInt(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number) : fallback || 0
}

function panelUnitsOf(panel) {
  return panel && Array.isArray(panel.units) ? panel.units : []
}

export function normalizePanelOrderList(order) {
  const result = []
  for (const id of Array.isArray(order) ? order : []) {
    if (PANEL_IDS.indexOf(id) >= 0 && result.indexOf(id) < 0) result.push(id)
  }
  for (const id of PANEL_IDS) if (result.indexOf(id) < 0) result.push(id)
  return result
}

function panelVisibleInState(windowState, id) {
  const panel = windowState && windowState.panels ? windowState.panels[id] : null
  if (!panel || panel.hidden) return false
  if (id === 'ai') return panelUnitsOf(panel).length > 0
  return true
}

function panelRenderableByCapability(available, id) {
  return !available || typeof available !== 'object' || available[id] !== false
}

export function panelMinForUnits(units, options) {
  const list = Array.isArray(units) ? units : []
  if (list.length === 0) return 0
  const rawSplitter = options && options.splitter
  const splitter =
    rawSplitter !== undefined && rawSplitter !== null && Number.isFinite(Number(rawSplitter))
      ? Math.max(0, Math.round(Number(rawSplitter)))
      : UNIT_SPLITTER
  const customMap = options && options.unitMinWidth ? options.unitMinWidth : null
  const sum = list.reduce((total, unit) => {
    const custom = customMap && unit ? customMap[unit.kind] : undefined
    const fallback =
      Number.isFinite(Number(custom)) && Number(custom) > 0
        ? Math.round(Number(custom))
        : UNIT_MIN_WIDTH[unit && unit.kind] || 0
    const own = unit && Number.isFinite(Number(unit.minWidth)) ? Number(unit.minWidth) : fallback
    return total + own
  }, 0)
  return sum + splitter * (list.length - 1)
}

function visiblePanelMin(windowState, id) {
  const panel = windowState && windowState.panels ? windowState.panels[id] : null
  if (id === 'ai') return panelMinForUnits(panelUnitsOf(panel))
  return UNIT_MIN_WIDTH[id] || 0
}

/**
 * Preferred multi-panel target width of one panel (never below its current
 * minimum; falls back to `lastWidth`, `width`, or `PANEL_COMFORT_WIDTH[id]`).
 */
export function preferredWidthOf(windowState, id) {
  const panel = windowState && windowState.panels ? windowState.panels[id] : null
  const min = visiblePanelMin(windowState, id)
  if (!panel) return Math.max(min, PANEL_COMFORT_WIDTH[id] || 0)
  const rawPreferred = Number(panel.preferredWidth)
  const rawLast = Number(panel.lastWidth)
  const rawWidth = Number(panel.width)
  let base = PANEL_COMFORT_WIDTH[id] || 0
  if (Number.isFinite(rawPreferred) && rawPreferred > 0) base = rawPreferred
  else if (Number.isFinite(rawLast) && rawLast > 0) base = rawLast
  else if (!panel.hidden && Number.isFinite(rawWidth) && rawWidth > 0) base = rawWidth
  if (id === 'ai') {
    const unitCount = panelUnitsOf(panel).length
    if (unitCount > 1 && !(Number.isFinite(rawPreferred) && rawPreferred > 0)) {
      base = Math.max(base, unitCount * PANEL_COMFORT_WIDTH.ai + UNIT_SPLITTER * (unitCount - 1))
    }
  }
  return Math.max(min, Math.round(base))
}

/**
 * Distribute `room` pixels across `order` in proportion to `weights` using
 * water-filling so no panel falls below `mins[id]`.
 *
 * When `room >= Σ mins[id]`, the returned integer widths sum to `room` exactly.
 * When `room < Σ mins[id]`, every panel locks to `mins[id]`.
 */
export function distributeProportionally(order, room, weights, mins) {
  const widths = { ai: 0, files: 0, preview: 0 }
  const visible = Array.isArray(order) ? order.filter((id) => PANEL_IDS.indexOf(id) >= 0) : []
  if (visible.length === 0) return widths

  const safeRoom = Math.max(0, Math.round(Number(room) || 0))
  const minOf = {}
  const weightOf = {}
  let minSum = 0
  for (const id of visible) {
    const rawMin = mins && mins[id]
    minOf[id] = Math.max(
      0,
      Math.round(
        rawMin !== undefined && rawMin !== null && Number.isFinite(Number(rawMin))
          ? Number(rawMin)
          : UNIT_MIN_WIDTH[id] || 0,
      ),
    )
    minSum += minOf[id]
    const rawWeight = weights && weights[id]
    weightOf[id] =
      Number.isFinite(Number(rawWeight)) && Number(rawWeight) > 0 ? Number(rawWeight) : Math.max(1, minOf[id])
  }

  if (safeRoom <= minSum) {
    for (const id of visible) widths[id] = minOf[id]
    return widths
  }

  const locked = new Set()
  let lockedSum = 0
  while (locked.size < visible.length) {
    const unlocked = visible.filter((id) => !locked.has(id))
    const remainingRoom = Math.max(0, safeRoom - lockedSum)
    const weightSum = unlocked.reduce((sum, id) => sum + weightOf[id], 0)
    let newlyLocked = false
    for (const id of unlocked) {
      const share = weightSum > 0 ? remainingRoom * (weightOf[id] / weightSum) : 0
      if (share < minOf[id]) {
        locked.add(id)
        widths[id] = minOf[id]
        lockedSum += minOf[id]
        newlyLocked = true
      }
    }
    if (!newlyLocked) {
      let totalAssigned = lockedSum
      for (const id of unlocked) {
        const w = Math.max(minOf[id], Math.round(weightSum > 0 ? remainingRoom * (weightOf[id] / weightSum) : 0))
        widths[id] = w
        totalAssigned += w
      }
      let delta = safeRoom - totalAssigned
      if (delta !== 0 && unlocked.length > 0) {
        // Assign integer rounding slack carefully without dropping below mins[id].
        const sorted = unlocked.slice().sort((a, b) => {
          if (weightOf[b] !== weightOf[a]) return weightOf[b] - weightOf[a]
          if (a === 'preview' && b !== 'preview') return -1
          if (b === 'preview' && a !== 'preview') return 1
          return 0
        })
        let guard = 0
        while (delta !== 0 && guard < 16) {
          guard += 1
          const step = delta > 0 ? 1 : -1
          let moved = false
          for (const id of sorted) {
            if (step > 0 || widths[id] + step >= minOf[id]) {
              widths[id] += step
              delta -= step
              moved = true
              if (delta === 0) break
            }
          }
          if (!moved) break
        }
      }
      break
    }
  }
  return widths
}

/**
 * Distribute `windowWidth` across visible panels in `ratios` proportion (e.g.
 * `{ ai: 1, files: 1, preview: 2 }`) via water-filling so no panel violates
 * `mins[id]`, while summing exactly to `windowWidth - splitters` when feasible.
 */
export function computePanelRatioWidths(windowWidth, mins, ratios, order) {
  const weights = {}
  const ratioMap = ratios && typeof ratios === 'object' ? ratios : { ai: 1, files: 1, preview: 2 }
  const sourceOrder = Array.isArray(order) && order.length > 0 ? order : PANEL_IDS
  const visible = []
  for (const rawId of sourceOrder) {
    const id = text(rawId)
    if (PANEL_IDS.indexOf(id) < 0 || visible.indexOf(id) >= 0) continue
    const rawWeight = Number(ratioMap[id])
    weights[id] = Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : 1
    visible.push(id)
  }
  if (visible.length === 0) return { ai: 0, files: 0, preview: 0 }
  const splitters = PANEL_SPLITTER * Math.max(0, visible.length - 1)
  const room = Math.max(0, Math.round(Number(windowWidth) || 0) - splitters)
  return distributeProportionally(visible, room, weights, mins)
}

/**
 * Solve rendered panel widths for a canonical window state inside `windowWidth`.
 *
 * Rules:
 *   - Solo visible panel fills `Math.max(mins[id], room)`.
 *   - When `room >= Σ targets`: every panel receives its `preferredWidth` (`targets[id]`)
 *     and surplus room goes to `files` when visible (otherwise distributed
 *     proportionally by `targets`).
 *   - When `Σ mins <= room < Σ targets`: all visible panels share the compression
 *     proportionally by `targets` via water-filling, keeping `>= mins[id]` (`overflow = 0`).
 *   - When `room < Σ mins`: every visible panel locks at `mins[id]` and `overflow = Σ mins - room`.
 */
export function solvePanelWidths(windowState, windowWidth, options) {
  const available = options ? options.available : undefined
  const order = normalizePanelOrderList(windowState && windowState.panelOrder)
  const visible = order.filter(
    (id) => panelVisibleInState(windowState, id) && panelRenderableByCapability(available, id),
  )
  const widths = { ai: 0, files: 0, preview: 0 }
  const mins = { ai: 0, files: 0, preview: 0 }
  const targets = { ai: 0, files: 0, preview: 0 }
  for (const id of visible) {
    mins[id] = visiblePanelMin(windowState, id)
    targets[id] = Math.max(mins[id], preferredWidthOf(windowState, id))
  }
  const splitters = PANEL_SPLITTER * Math.max(0, visible.length - 1)
  const total = Math.max(0, Math.round(Number(windowWidth) || 0))
  if (visible.length === 0) {
    return {
      order: visible,
      widths,
      mins,
      targets,
      splitters,
      minWidth: 0,
      windowWidth: total,
      overflow: 0,
      filler: '',
    }
  }
  const minWidth = visible.reduce((sum, id) => sum + mins[id], 0) + splitters
  const minRoom = minWidth - splitters
  const room = Math.max(0, total - splitters)

  if (visible.length === 1) {
    const only = visible[0]
    widths[only] = Math.max(mins[only], room)
    const overflow = Math.max(0, mins[only] - room)
    return { order: visible, widths, mins, targets, splitters, minWidth, windowWidth: total, overflow, filler: only }
  }

  if (room < minRoom) {
    if (options && options.allowProportionalSqueeze === true) {
      const floor = Math.min(120, Math.max(60, Math.floor(room / visible.length)))
      const relaxedMins = {}
      for (const id of visible) relaxedMins[id] = floor
      const squeezed = distributeProportionally(visible, room, targets, relaxedMins)
      for (const id of visible) widths[id] = squeezed[id]
      return {
        order: visible,
        widths,
        mins,
        targets,
        splitters,
        minWidth,
        windowWidth: total,
        overflow: 0,
        squeezed: true,
        filler: visible[0] || '',
      }
    }
    for (const id of visible) widths[id] = mins[id]
    return {
      order: visible,
      widths,
      mins,
      targets,
      splitters,
      minWidth,
      windowWidth: total,
      overflow: minRoom - room,
      filler: visible[0] || '',
    }
  }

  const targetSum = visible.reduce((sum, id) => sum + targets[id], 0)
  if (room >= targetSum) {
    const surplus = room - targetSum
    if (visible.indexOf('files') >= 0) {
      for (const id of visible) widths[id] = targets[id]
      widths.files += surplus
    } else {
      const distributed = distributeProportionally(visible, room, targets, targets)
      for (const id of visible) widths[id] = distributed[id]
    }
  } else {
    const compressed = distributeProportionally(visible, room, targets, mins)
    for (const id of visible) widths[id] = compressed[id]
  }

  return {
    order: visible,
    widths,
    mins,
    targets,
    splitters,
    minWidth,
    windowWidth: total,
    overflow: 0,
    filler: visible[0] || '',
  }
}

/**
 * Solve visible panel widths when dragging the left (`w`) or right (`e`)
 * outer window border to `nextW`.
 *
 * Outermost visible panel on that edge stretches/compresses first. When
 * shrinking past its `minWidth`, the remainder cascades progressively inward.
 */
export function solveEdgeResize(order, startWidths, mins, startW, nextW, side) {
  const visible = Array.isArray(order) ? order.filter((id) => PANEL_IDS.indexOf(id) >= 0) : []
  const result = { ai: 0, files: 0, preview: 0 }
  if (visible.length === 0) return result

  const splitters = PANEL_SPLITTER * Math.max(0, visible.length - 1)
  const minOf = {}
  let minSum = 0
  let startRoom = 0
  for (const id of visible) {
    const rawMin = mins && mins[id]
    minOf[id] = Math.max(0, Math.round(Number.isFinite(Number(rawMin)) ? Number(rawMin) : UNIT_MIN_WIDTH[id] || 0))
    minSum += minOf[id]
    const w = Math.max(minOf[id], Math.round(Number(startWidths && startWidths[id]) || minOf[id]))
    result[id] = w
    startRoom += w
  }

  const targetRoom = Math.max(minSum, Math.round(Number(nextW) || 0) - splitters)
  const delta = targetRoom - startRoom
  void startW
  if (delta === 0) return result

  if (visible.length === 1) {
    result[visible[0]] = Math.max(minOf[visible[0]], targetRoom)
    return result
  }

  if (delta > 0) {
    const edgeId = side === 'w' ? visible[0] : visible[visible.length - 1]
    result[edgeId] += delta
    return result
  }

  let shrink = -delta
  const cascade = side === 'w' ? visible.slice() : visible.slice().reverse()
  for (const id of cascade) {
    if (shrink <= 0) break
    const available = Math.max(0, result[id] - minOf[id])
    const take = Math.min(available, shrink)
    result[id] -= take
    shrink -= take
  }
  return result
}

/**
 * Solve visible panel widths when dragging a corner handle (`sw`, `se`, `nw`, `ne`):
 * all visible panels scale proportionally while respecting each panel's minimum.
 */
export function solveCornerResize(order, startWidths, mins, nextW) {
  const visible = Array.isArray(order) ? order.filter((id) => PANEL_IDS.indexOf(id) >= 0) : []
  if (visible.length === 0) return { ai: 0, files: 0, preview: 0 }
  const splitters = PANEL_SPLITTER * Math.max(0, visible.length - 1)
  const room = Math.max(0, Math.round(Number(nextW) || 0) - splitters)
  const weights = {}
  for (const id of visible) {
    const raw = Number(startWidths && startWidths[id])
    weights[id] =
      Number.isFinite(raw) && raw > 0 ? raw : Math.max(1, Number(mins && mins[id]) || UNIT_MIN_WIDTH[id] || 1)
  }
  return distributeProportionally(visible, room, weights, mins)
}

function withHiddenPanelState(windowState, panelId) {
  const panel = windowState && windowState.panels ? windowState.panels[panelId] : null
  if (!panel || panel.hidden) return windowState
  const units = panelUnitsOf(panel).map((unit) => ({
    ...unit,
    lastWidth: unit.width || unit.lastWidth,
    lastShare: unit.widthShare || unit.lastShare,
    width: 0,
    widthShare: 0,
    hidden: true,
  }))
  const preservedPreferred = preferredWidthOf(windowState, panelId)
  return {
    ...windowState,
    panels: {
      ...windowState.panels,
      [panelId]: {
        ...panel,
        hidden: true,
        width: 0,
        preferredWidth: preservedPreferred,
        lastWidth: preservedPreferred,
        minWidth: 0,
        units,
      },
    },
  }
}

function withShownPanelState(windowState, panelId) {
  const panel = windowState && windowState.panels ? windowState.panels[panelId] : null
  if (!panel || !panel.hidden) return windowState
  const units = panelUnitsOf(panel)
  const minWidth = panelId === 'ai' ? panelMinForUnits(units) : UNIT_MIN_WIDTH[panelId] || 0
  const preferred = Math.max(minWidth, preferredWidthOf(windowState, panelId))
  let nextUnits = units
  if (panelId === 'ai' && units.length > 0) {
    const unitMin = UNIT_MIN_WIDTH.ai
    const room = Math.max(0, preferred - UNIT_SPLITTER * (units.length - 1))
    const shares = units.map((unit) => Math.max(0, Number(unit.lastWidth || unit.width) || unitMin))
    const total = shares.reduce((sum, w) => sum + w, 0) || units.length
    const widths = shares.map((w) => Math.max(unitMin, Math.round((room * w) / total)))
    let delta = room - widths.reduce((sum, w) => sum + w, 0)
    if (delta !== 0) {
      let cursor = widths.indexOf(Math.max.apply(null, widths))
      if (cursor < 0) cursor = 0
      widths[cursor] = Math.max(unitMin, widths[cursor] + delta)
    }
    nextUnits = units.map((unit, index) => ({
      ...unit,
      width: widths[index],
      widthShare: room > 0 ? widths[index] / room : 1 / units.length,
      lastWidth: widths[index],
      lastShare: room > 0 ? widths[index] / room : 1 / units.length,
      hidden: false,
    }))
  } else if (units.length > 0) {
    nextUnits = units.map((unit) => ({
      ...unit,
      width: preferred,
      widthShare: 1,
      lastWidth: preferred,
      lastShare: 1,
      hidden: false,
    }))
  }
  return {
    ...windowState,
    panels: {
      ...windowState.panels,
      [panelId]: {
        ...panel,
        hidden: false,
        width: preferred,
        preferredWidth: preferred,
        lastWidth: preferred,
        minWidth,
        units: nextUnits,
      },
    },
  }
}

function applyTransientSolvedWidths(windowState, layout) {
  let next = windowState
  for (const id of layout.order) {
    const panel = next.panels[id]
    if (!panel || panel.hidden) continue
    const width = layout.widths[id]
    const units = panelUnitsOf(panel)
    if (id !== 'ai') {
      const minWidth = UNIT_MIN_WIDTH[id] || 0
      const preservedPreferred = preferredWidthOf(next, id)
      next = {
        ...next,
        panels: {
          ...next.panels,
          [id]: {
            ...panel,
            width,
            preferredWidth: preservedPreferred,
            lastWidth: preservedPreferred,
            minWidth,
            units: units.map((unit) => ({ ...unit, width, widthShare: 1, hidden: false })),
          },
        },
      }
      continue
    }
    const minWidth = panelMinForUnits(units)
    const preservedPreferred = preferredWidthOf(next, 'ai')
    if (units.length === 0) {
      next = {
        ...next,
        panels: {
          ...next.panels,
          ai: { ...panel, width, preferredWidth: preservedPreferred, lastWidth: preservedPreferred, minWidth: 0 },
        },
      }
      continue
    }
    const room = Math.max(0, width - UNIT_SPLITTER * (units.length - 1))
    const squeezed = Boolean(layout && layout.squeezed)
    const unitFloor = squeezed
      ? Math.min(UNIT_MIN_WIDTH.ai, Math.max(0, Math.floor(room / units.length)))
      : UNIT_MIN_WIDTH.ai
    const weights = units.map((unit) => Math.max(1, Number(unit.lastWidth || unit.width) || UNIT_MIN_WIDTH.ai))
    const totalW = weights.reduce((sum, w) => sum + w, 0) || units.length
    const fitted = weights.map((w) => Math.max(unitFloor, Math.round((room * w) / totalW)))
    const delta = room - fitted.reduce((sum, w) => sum + w, 0)
    if (delta !== 0) {
      let cursor = fitted.indexOf(Math.max.apply(null, fitted))
      if (cursor < 0) cursor = 0
      fitted[cursor] = Math.max(unitFloor, fitted[cursor] + delta)
    }
    next = {
      ...next,
      panels: {
        ...next.panels,
        ai: {
          ...panel,
          width,
          preferredWidth: preservedPreferred,
          lastWidth: preservedPreferred,
          minWidth,
          units: units.map((unit, index) => ({
            ...unit,
            width: fitted[index],
            widthShare: room > 0 ? fitted[index] / room : 1 / units.length,
            hidden: false,
          })),
        },
      },
    }
  }
  return next
}

function resolveAvailableCanvasWidth(options) {
  const rawCanvasW = Number(options && options.canvasWidth)
  const borderX = Math.max(0, toInt(options && options.borderX, 2))
  if (!Number.isFinite(rawCanvasW) || rawCanvasW <= 0) return Infinity
  return Math.max(1, Math.round(rawCanvasW) - borderX)
}

function clampFrameGeometry(idealX, nextW, maxCanvasW) {
  if (!Number.isFinite(maxCanvasW)) {
    return { x: Math.max(0, Math.round(idealX)), clamped: idealX < 0 }
  }
  if (nextW > maxCanvasW) {
    return { x: 0, clamped: idealX !== 0 }
  }
  const maxX = Math.max(0, maxCanvasW - nextW)
  const x = Math.max(0, Math.min(maxX, Math.round(idealX)))
  return { x, clamped: x !== Math.round(idealX) }
}

/**
 * Plan window geometry + canonical panel state after a layout growth (used when
 * adding a concurrent AI unit or ensuring window minimums after external edits).
 */
export function planWindowGrowthForPanels(windowState, winGeometry, anchorSide, options) {
  if (!windowState || !winGeometry) return null
  const available = options ? options.available : undefined
  const layoutOrder = solvePanelWidths(windowState, Number(winGeometry.w) || DEFAULT_WINDOW_SIZE.w, { available })
  const order = layoutOrder.order
  const splitters = layoutOrder.splitters
  const sumPref = order.reduce((sum, id) => sum + preferredWidthOf(windowState, id), 0) + splitters
  const minNeeded = Math.max(WINDOW_MIN.w, layoutOrder.minWidth)
  const currentW = Math.max(1, Math.round(Number(winGeometry.w) || DEFAULT_WINDOW_SIZE.w))
  const currentX = Math.round(Number(winGeometry.x) || 0)

  if (winGeometry.maximized === true || Boolean(winGeometry.tile)) {
    const fitted = solvePanelWidths(windowState, currentW, { available, allowProportionalSqueeze: true })
    return {
      windowState: applyTransientSolvedWidths(windowState, fitted),
      geometry: {
        x: currentX,
        y: Math.round(Number(winGeometry.y) || 0),
        w: currentW,
        h: Math.round(Number(winGeometry.h) || DEFAULT_WINDOW_SIZE.h),
      },
      layout: fitted,
      panelShift: winGeometry.panelShift || null,
      shifted: false,
    }
  }

  const desiredW = Math.max(currentW, sumPref, minNeeded)
  const maxCanvasW = resolveAvailableCanvasWidth(options)
  const nextW = Number.isFinite(maxCanvasW) ? Math.max(minNeeded, Math.min(desiredW, maxCanvasW)) : desiredW
  const deltaW = nextW - currentW
  const idealX = anchorSide === 'left' ? currentX - deltaW : currentX
  const { x: nextX } = clampFrameGeometry(idealX, nextW, maxCanvasW)
  const fitted = solvePanelWidths(windowState, nextW, { available })
  return {
    windowState: applyTransientSolvedWidths(windowState, fitted),
    geometry: {
      x: nextX,
      y: Math.round(Number(winGeometry.y) || 0),
      w: nextW,
      h: Math.round(Number(winGeometry.h) || DEFAULT_WINDOW_SIZE.h),
    },
    layout: fitted,
    panelShift: winGeometry.panelShift || null,
    shifted: nextX !== currentX || nextW !== currentW,
  }
}

/**
 * Unified toggle planner: handles showing & hiding any panel across floating,
 * canvas-clamped, and maximized windows.
 */
export function planPanelToggle(windowState, winGeometry, panelId, options) {
  if (!windowState || !winGeometry) return { ok: false, reason: 'no-window' }
  const id = text(panelId)
  const panel = windowState.panels ? windowState.panels[id] : null
  if (!panel) return { ok: false, reason: 'unknown-panel' }

  const available = options ? options.available : undefined
  const currentW = Math.max(1, Math.round(Number(winGeometry.w) || DEFAULT_WINDOW_SIZE.w))
  const currentX = Math.round(Number(winGeometry.x) || 0)
  const currentY = Math.round(Number(winGeometry.y) || 0)
  const currentH = Math.max(1, Math.round(Number(winGeometry.h) || DEFAULT_WINDOW_SIZE.h))
  const maximized = winGeometry.maximized === true
  const boundsLocked = maximized || Boolean(winGeometry.tile)
  const sizeEpoch = Number(winGeometry.sizeEpoch) || 0
  const maxCanvasW = resolveAvailableCanvasWidth(options)
  const beforeLayout = solvePanelWidths(windowState, currentW, {
    available,
    allowProportionalSqueeze: boundsLocked,
  })
  const beforeOrder = beforeLayout.order

  // -------------------------------------------------------------------------
  // HIDE
  // -------------------------------------------------------------------------
  if (!panel.hidden) {
    if (beforeOrder.length <= 1 || beforeOrder.indexOf(id) < 0) {
      return { ok: false, reason: 'last-panel' }
    }
    const anchor = beforeOrder[0] === id ? 'left' : 'right'
    const nextStateBase = withHiddenPanelState(windowState, id)
    const afterProbe = solvePanelWidths(nextStateBase, currentW, {
      available,
      allowProportionalSqueeze: boundsLocked,
    })
    const afterOrder = afterProbe.order

    if (boundsLocked) {
      const fitted = solvePanelWidths(nextStateBase, currentW, {
        available,
        allowProportionalSqueeze: true,
      })
      return {
        ok: true,
        hidden: true,
        anchor,
        windowState: applyTransientSolvedWidths(nextStateBase, fitted),
        geometry: { x: currentX, y: currentY, w: currentW, h: currentH },
        geometryChanged: false,
        panelShift: null,
        layout: fitted,
      }
    }

    const minAfter = Math.max(WINDOW_MIN.w, afterProbe.minWidth)
    const sumPrefAfter =
      afterOrder.reduce((sum, entryId) => sum + preferredWidthOf(nextStateBase, entryId), 0) + afterProbe.splitters
    const baseW = Math.max(WINDOW_MIN.w, toInt(nextStateBase.baseWidth, DEFAULT_WINDOW_SIZE.w))
    const desiredW =
      afterOrder.length === 1 ? Math.max(baseW, sumPrefAfter, minAfter) : Math.max(baseW, sumPrefAfter, minAfter)
    const nextW = Math.max(minAfter, Math.min(currentW, desiredW))

    const existingShifts =
      winGeometry.panelShift && typeof winGeometry.panelShift === 'object' ? { ...winGeometry.panelShift } : {}
    const recorded = existingShifts[id]
    let nextX
    if (recorded && Number(recorded.epoch) === sizeEpoch && Number.isFinite(Number(recorded.x))) {
      nextX = clampFrameGeometry(Number(recorded.x), nextW, maxCanvasW).x
    } else if (anchor === 'left') {
      nextX = clampFrameGeometry(currentX + Math.max(0, currentW - nextW), nextW, maxCanvasW).x
    } else {
      nextX = clampFrameGeometry(currentX, nextW, maxCanvasW).x
    }
    delete existingShifts[id]
    const nextShiftMap = Object.keys(existingShifts).length > 0 ? existingShifts : null

    const fitted = solvePanelWidths(nextStateBase, nextW, { available })
    const nextState = applyTransientSolvedWidths(nextStateBase, fitted)
    return {
      ok: true,
      hidden: true,
      anchor,
      windowState: nextState,
      geometry: { x: nextX, y: currentY, w: nextW, h: currentH },
      geometryChanged: nextX !== currentX || nextW !== currentW,
      panelShift: nextShiftMap,
      layout: fitted,
    }
  }

  // -------------------------------------------------------------------------
  // SHOW
  // -------------------------------------------------------------------------
  const nextStateBase = withShownPanelState(windowState, id)
  const afterProbe = solvePanelWidths(nextStateBase, currentW, {
    available,
    allowProportionalSqueeze: boundsLocked,
  })
  const afterOrder = afterProbe.order
  const anchor = afterOrder[0] === id ? 'left' : 'right'

  if (boundsLocked) {
    const fitted = solvePanelWidths(nextStateBase, currentW, {
      available,
      allowProportionalSqueeze: true,
    })
    return {
      ok: true,
      hidden: false,
      anchor,
      grown: false,
      windowState: applyTransientSolvedWidths(nextStateBase, fitted),
      geometry: { x: currentX, y: currentY, w: currentW, h: currentH },
      geometryChanged: false,
      panelShift: null,
      layout: fitted,
    }
  }

  const minAfter = Math.max(WINDOW_MIN.w, afterProbe.minWidth)
  const sumPrefAfter =
    afterOrder.reduce((sum, entryId) => sum + preferredWidthOf(nextStateBase, entryId), 0) + afterProbe.splitters
  const desiredW = Math.max(currentW, sumPrefAfter, minAfter)
  const nextW = Number.isFinite(maxCanvasW) ? Math.max(minAfter, Math.min(desiredW, maxCanvasW)) : desiredW
  const deltaW = nextW - currentW
  const idealX = anchor === 'left' ? currentX - deltaW : currentX
  const { x: nextX, clamped } = clampFrameGeometry(idealX, nextW, maxCanvasW)

  const existingShifts =
    winGeometry.panelShift && typeof winGeometry.panelShift === 'object' ? { ...winGeometry.panelShift } : {}
  if (clamped) {
    existingShifts[id] = { x: currentX, w: currentW, epoch: sizeEpoch }
  } else {
    delete existingShifts[id]
  }
  const nextShiftMap = Object.keys(existingShifts).length > 0 ? existingShifts : null

  const fitted = solvePanelWidths(nextStateBase, nextW, { available })
  const nextState = applyTransientSolvedWidths(nextStateBase, fitted)
  return {
    ok: true,
    hidden: false,
    anchor,
    grown: nextW > currentW,
    windowState: nextState,
    geometry: { x: nextX, y: currentY, w: nextW, h: currentH },
    geometryChanged: nextX !== currentX || nextW !== currentW,
    panelShift: nextShiftMap,
    layout: fitted,
  }
}

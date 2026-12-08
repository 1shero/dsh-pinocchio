// Pure desktop grid-layout, sorting, snap-to-grid free placement and
// localStorage persistence helpers. Zero module-level mutable state; no DOM or React.
import { dirName } from '../core/paths.js'
import { sortEntries } from '../files/file-info.js'

export const DESKTOP_LAYOUT_KEY = 'fm.desktop-layout.v1'
export const DESKTOP_GRID_CELL_W = 80
export const DESKTOP_GRID_CELL_H = 104
export const DESKTOP_GRID_GAP = 4
export const DESKTOP_GRID_PADDING = 16
export const DESKTOP_GRID_PITCH_X = DESKTOP_GRID_CELL_W + DESKTOP_GRID_GAP
export const DESKTOP_GRID_PITCH_Y = DESKTOP_GRID_CELL_H + DESKTOP_GRID_GAP
export const DESKTOP_DEFAULT_COLS = 10
export const DESKTOP_DEFAULT_ROWS = 6
export const DESKTOP_POSITIONS_LIMIT = 1000
export const DESKTOP_LAYOUT_FLOWS = Object.freeze(['vertical', 'horizontal'])
export const DESKTOP_SORT_KEYS = Object.freeze(['name', 'mtime', 'size', 'type'])

export const DEFAULT_DESKTOP_LAYOUT = Object.freeze({
  flow: 'vertical',
  sortKey: 'name',
  sortDir: 'asc',
  dirsFirst: true,
  stacksEnabled: false,
  positions: Object.freeze({}),
})

/** Normalize a file path for position-map keys (Windows case- & slash-insensitive). */
export function desktopItemKey(value) {
  return String(value || '')
    .replace(/[\\/]+/g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase()
}

function cellKey(col, row) {
  return col + ',' + row
}

function sanitizePositions(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  let count = 0
  for (const [rawKey, pos] of Object.entries(source)) {
    if (count >= DESKTOP_POSITIONS_LIMIT) break
    const key = desktopItemKey(rawKey)
    if (!key || !pos || typeof pos !== 'object') continue
    const col = Number(pos.col)
    const row = Number(pos.row)
    if (!Number.isFinite(col) || !Number.isFinite(row) || col < 0 || row < 0) continue
    out[key] = {
      col: Math.floor(col),
      row: Math.floor(row),
    }
    count += 1
  }
  return out
}

/** Normalize persisted desktop layout preferences, falling back safely on corrupt fields. */
export function sanitizeDesktopLayout(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const flow = source.flow === 'horizontal' ? 'horizontal' : 'vertical'
  const sortKey = DESKTOP_SORT_KEYS.includes(source.sortKey) ? source.sortKey : 'name'
  const sortDir = source.sortDir === 'desc' ? 'desc' : 'asc'
  const dirsFirst = source.dirsFirst !== false
  const stacksEnabled = source.stacksEnabled === true
  return {
    flow,
    sortKey,
    sortDir,
    dirsFirst,
    stacksEnabled,
    positions: sanitizePositions(source.positions),
  }
}

/** Load desktop layout preferences from localStorage; missing/corrupt entries yield defaults. */
export function loadDesktopLayout(storage) {
  if (!storage || typeof storage.getItem !== 'function') return sanitizeDesktopLayout(null)
  try {
    const raw = storage.getItem(DESKTOP_LAYOUT_KEY)
    if (!raw) return sanitizeDesktopLayout(null)
    return sanitizeDesktopLayout(JSON.parse(raw))
  } catch {
    return sanitizeDesktopLayout(null)
  }
}

/** Best-effort write of desktop layout preferences to localStorage. */
export function saveDesktopLayout(storage, next) {
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    const clean = sanitizeDesktopLayout(next)
    storage.setItem(DESKTOP_LAYOUT_KEY, JSON.stringify(clean))
    return true
  } catch {
    return false
  }
}

/** Resolve effective desktop grid cell dimensions from optional zoom metrics. */
export function resolveDesktopCellMetrics(cellMetrics = null) {
  const rawW = Number(cellMetrics && cellMetrics.cellW)
  const rawH = Number(cellMetrics && cellMetrics.cellH)
  const cellW = Number.isFinite(rawW) && rawW > 0 ? rawW : DESKTOP_GRID_CELL_W
  const cellH = Number.isFinite(rawH) && rawH > 0 ? rawH : DESKTOP_GRID_CELL_H
  return {
    cellW,
    cellH,
    pitchX: cellW + DESKTOP_GRID_GAP,
    pitchY: cellH + DESKTOP_GRID_GAP,
  }
}

/** Compute visible column & row capacity of `.fm-grid` from its client dimensions. */
export function desktopGridCapacity(width, height, cellMetrics = null) {
  const w = Number(width)
  const h = Number(height)
  const { pitchX, pitchY } = resolveDesktopCellMetrics(cellMetrics)
  const cols =
    Number.isFinite(w) && w > 0
      ? Math.max(1, Math.floor((w - DESKTOP_GRID_PADDING * 2 + DESKTOP_GRID_GAP) / pitchX))
      : DESKTOP_DEFAULT_COLS
  const rows =
    Number.isFinite(h) && h > 0
      ? Math.max(1, Math.floor((h - DESKTOP_GRID_PADDING * 2 + DESKTOP_GRID_GAP) / pitchY))
      : DESKTOP_DEFAULT_ROWS
  return { cols, rows }
}

/** Map pointer coordinates inside `.fm-grid` to zero-based `(col, row)` grid coordinates. */
export function pointToDesktopCell(
  clientX,
  clientY,
  gridRect,
  scrollLeft = 0,
  scrollTop = 0,
  grabOffset = null,
  cellMetrics = null,
) {
  const rect = gridRect && typeof gridRect === 'object' ? gridRect : { left: 0, top: 0 }
  const { cellW, cellH, pitchX, pitchY } = resolveDesktopCellMetrics(cellMetrics)
  const contentX = (Number(clientX) || 0) - (Number(rect.left) || 0) + (Number(scrollLeft) || 0)
  const contentY = (Number(clientY) || 0) - (Number(rect.top) || 0) + (Number(scrollTop) || 0)
  let sampleX = contentX
  let sampleY = contentY
  if (
    grabOffset &&
    typeof grabOffset === 'object' &&
    Number.isFinite(Number(grabOffset.x)) &&
    Number.isFinite(Number(grabOffset.y))
  ) {
    sampleX = contentX - Number(grabOffset.x) + cellW / 2
    sampleY = contentY - Number(grabOffset.y) + cellH / 2
  }
  const col = Math.max(0, Math.floor((sampleX - DESKTOP_GRID_PADDING) / pitchX))
  const row = Math.max(0, Math.floor((sampleY - DESKTOP_GRID_PADDING) / pitchY))
  return { col, row }
}

/** Scan sequentially from `(0, 0)` along `flow` and return the first unoccupied cell. */
export function findFirstFreeCell(occupied, flow = 'vertical', gridSize = null) {
  const set = occupied instanceof Set ? occupied : new Set()
  const cols = Math.max(1, Math.floor(Number(gridSize && gridSize.cols) || DESKTOP_DEFAULT_COLS))
  const rows = Math.max(1, Math.floor(Number(gridSize && gridSize.rows) || DESKTOP_DEFAULT_ROWS))
  if (flow === 'horizontal') {
    for (let row = 0; row < 10000; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        if (!set.has(cellKey(col, row))) return { col, row }
      }
    }
  } else {
    for (let col = 0; col < 10000; col += 1) {
      for (let row = 0; row < rows; row += 1) {
        if (!set.has(cellKey(col, row))) return { col, row }
      }
    }
  }
  return { col: 0, row: 0 }
}

function isBetterCandidate(candidate, best, flow) {
  if (!best) return true
  if (candidate.outOfBand !== best.outOfBand) return candidate.outOfBand < best.outOfBand
  if (candidate.dist2 !== best.dist2) return candidate.dist2 < best.dist2
  if (candidate.manhattan !== best.manhattan) return candidate.manhattan < best.manhattan
  if (flow === 'horizontal') {
    if (candidate.absDr !== best.absDr) return candidate.absDr < best.absDr
    if (candidate.negDc !== best.negDc) return candidate.negDc < best.negDc
    if (candidate.negDr !== best.negDr) return candidate.negDr < best.negDr
    return candidate.row !== best.row ? candidate.row < best.row : candidate.col < best.col
  }
  if (candidate.absDc !== best.absDc) return candidate.absDc < best.absDc
  if (candidate.negDr !== best.negDr) return candidate.negDr < best.negDr
  if (candidate.negDc !== best.negDc) return candidate.negDc < best.negDc
  return candidate.col !== best.col ? candidate.col < best.col : candidate.row < best.row
}

/** Find the nearest unoccupied cell to `(targetCol, targetRow)`, preferring in-band slots. */
export function findNearestFreeCell(targetCol, targetRow, occupied, flow = 'vertical', gridSize = null) {
  const set = occupied instanceof Set ? occupied : new Set()
  const baseCol = Math.max(0, Math.floor(Number(targetCol) || 0))
  const baseRow = Math.max(0, Math.floor(Number(targetRow) || 0))
  if (!set.has(cellKey(baseCol, baseRow))) return { col: baseCol, row: baseRow }

  const cols = Math.max(1, Math.floor(Number(gridSize && gridSize.cols) || DESKTOP_DEFAULT_COLS))
  const rows = Math.max(1, Math.floor(Number(gridSize && gridSize.rows) || DESKTOP_DEFAULT_ROWS))
  const maxRadius = Math.max(cols, rows, 16) + 8

  let best = null
  for (let r = 1; r <= maxRadius; r += 1) {
    // Once we have an in-band match and the ring distance squared exceeds it,
    // no further ring can beat it.
    if (best && best.outOfBand === 0 && r * r > best.dist2) break
    for (let dc = -r; dc <= r; dc += 1) {
      for (let dr = -r; dr <= r; dr += 1) {
        if (Math.abs(dc) !== r && Math.abs(dr) !== r) continue
        const col = baseCol + dc
        const row = baseRow + dr
        if (col < 0 || row < 0) continue
        if (set.has(cellKey(col, row))) continue
        const outOfBand =
          flow === 'horizontal' ? (baseCol < cols && col >= cols ? 1 : 0) : baseRow < rows && row >= rows ? 1 : 0
        const candidate = {
          col,
          row,
          outOfBand,
          dist2: dc * dc + dr * dr,
          manhattan: Math.abs(dc) + Math.abs(dr),
          absDc: Math.abs(dc),
          absDr: Math.abs(dr),
          negDc: dc >= 0 ? 0 : 1,
          negDr: dr >= 0 ? 0 : 1,
        }
        if (isBetterCandidate(candidate, best, flow)) best = candidate
      }
    }
  }
  if (best) return { col: best.col, row: best.row }
  return findFirstFreeCell(set, flow, gridSize)
}

/**
 * Resolve every desktop entry to a unique `(col, row)` grid cell.
 * Existing saved positions are honored first; new/unpinned entries fill the
 * first free slots along `layout.flow` in `sortEntries` order.
 */
export function resolveDesktopGrid(entries, layout, gridSize = null) {
  const clean = sanitizeDesktopLayout(layout)
  const sorted = sortEntries(Array.isArray(entries) ? entries : [], clean.sortKey, clean.sortDir, clean.dirsFirst)
  const occupied = new Set()
  const placed = new Map()
  const remaining = []

  for (const entry of sorted) {
    if (!entry || !entry.path) continue
    const key = desktopItemKey(entry.path)
    if (!key || placed.has(key)) continue
    const saved = clean.positions[key]
    if (saved && !occupied.has(cellKey(saved.col, saved.row))) {
      occupied.add(cellKey(saved.col, saved.row))
      placed.set(key, { entry, key, col: saved.col, row: saved.row })
    } else {
      remaining.push({ entry, key })
    }
  }

  for (const item of remaining) {
    const cell = findFirstFreeCell(occupied, clean.flow, gridSize)
    occupied.add(cellKey(cell.col, cell.row))
    placed.set(item.key, { entry: item.entry, key: item.key, col: cell.col, row: cell.row })
  }

  const items = Array.from(placed.values())
  items.sort((left, right) => {
    if (clean.flow === 'horizontal') {
      return left.row - right.row || left.col - right.col
    }
    return left.col - right.col || left.row - right.row
  })
  const byKey = new Map(items.map((item) => [item.key, item]))
  const orderedEntries = items.map((item) => item.entry)
  return { items, byKey, orderedEntries }
}

/** Update flow/sort preferences and clear custom positions so icons rearrange cleanly. */
export function rearrangeDesktopLayout(layout, updates) {
  const clean = sanitizeDesktopLayout(layout)
  const patch = updates && typeof updates === 'object' ? updates : {}
  return sanitizeDesktopLayout(
    Object.assign({}, clean, patch, {
      positions: {},
    }),
  )
}

function appendPreservedPositions(nextPositions, occupied, oldPositions, currentKeys) {
  let count = Object.keys(nextPositions).length
  for (const [key, pos] of Object.entries(oldPositions)) {
    if (count >= DESKTOP_POSITIONS_LIMIT) break
    if (currentKeys.has(key) || Object.prototype.hasOwnProperty.call(nextPositions, key)) continue
    if (!pos || occupied.has(cellKey(pos.col, pos.row))) continue
    occupied.add(cellKey(pos.col, pos.row))
    nextPositions[key] = { col: pos.col, row: pos.row }
    count += 1
  }
}

/**
 * Move one or more desktop items to `(targetCol, targetRow)` while keeping
 * stationary icons pinned and multi-selection relative offsets intact.
 */
export function moveDesktopItemsToCell(entries, layout, params) {
  const p = params && typeof params === 'object' ? params : {}
  const clean = sanitizeDesktopLayout(layout)
  const resolved = resolveDesktopGrid(entries, clean, p.gridSize)
  const rawPaths = Array.isArray(p.paths) ? p.paths : []
  const movingKeySet = new Set()
  for (const path of rawPaths) {
    const key = desktopItemKey(path)
    if (key && resolved.byKey.has(key)) movingKeySet.add(key)
  }
  if (movingKeySet.size === 0) return clean

  const explicitAnchor = desktopItemKey(p.anchorPath)
  const anchorKey = explicitAnchor && movingKeySet.has(explicitAnchor) ? explicitAnchor : Array.from(movingKeySet)[0]
  const anchorItem = resolved.byKey.get(anchorKey)
  if (!anchorItem) return clean

  const movingItems = [anchorItem]
  for (const item of resolved.items) {
    if (item.key !== anchorKey && movingKeySet.has(item.key)) movingItems.push(item)
  }

  const targetCol = Math.max(0, Math.floor(Number(p.targetCol) || 0))
  const targetRow = Math.max(0, Math.floor(Number(p.targetRow) || 0))
  const minCol = Math.min(...movingItems.map((item) => item.col))
  const minRow = Math.min(...movingItems.map((item) => item.row))
  const deltaCol = Math.max(-minCol, targetCol - anchorItem.col)
  const deltaRow = Math.max(-minRow, targetRow - anchorItem.row)

  const occupied = new Set()
  const nextPositions = {}
  const currentKeys = new Set()

  for (const item of resolved.items) {
    currentKeys.add(item.key)
    if (movingKeySet.has(item.key)) continue
    occupied.add(cellKey(item.col, item.row))
    nextPositions[item.key] = { col: item.col, row: item.row }
  }

  for (const item of movingItems) {
    const desiredCol = Math.max(0, item.col + deltaCol)
    const desiredRow = Math.max(0, item.row + deltaRow)
    const cell = findNearestFreeCell(desiredCol, desiredRow, occupied, clean.flow, p.gridSize)
    occupied.add(cellKey(cell.col, cell.row))
    nextPositions[item.key] = cell
  }

  appendPreservedPositions(nextPositions, occupied, clean.positions, currentKeys)
  return sanitizeDesktopLayout(Object.assign({}, clean, { positions: nextPositions }))
}

/**
 * Place newly dropped external entries onto the desktop starting near
 * `(targetCol, targetRow)` without disturbing existing icons.
 */
export function placeIncomingDesktopEntries(entries, layout, params) {
  const p = params && typeof params === 'object' ? params : {}
  const clean = sanitizeDesktopLayout(layout)
  const newKeys = new Set(
    (Array.isArray(p.newPaths) ? p.newPaths : []).map((item) => desktopItemKey(item)).filter(Boolean),
  )
  if (newKeys.size === 0) return clean

  const allEntries = Array.isArray(entries) ? entries : []
  const existingEntries = allEntries.filter((entry) => entry && !newKeys.has(desktopItemKey(entry.path)))
  const existingGrid = resolveDesktopGrid(existingEntries, clean, p.gridSize)

  const occupied = new Set()
  const nextPositions = {}
  const currentKeys = new Set()

  for (const item of existingGrid.items) {
    currentKeys.add(item.key)
    occupied.add(cellKey(item.col, item.row))
    nextPositions[item.key] = { col: item.col, row: item.row }
  }

  const targetCol = Math.max(0, Math.floor(Number(p.targetCol) || 0))
  const targetRow = Math.max(0, Math.floor(Number(p.targetRow) || 0))
  for (const entry of allEntries) {
    if (!entry || !entry.path) continue
    const key = desktopItemKey(entry.path)
    if (!key || !newKeys.has(key) || currentKeys.has(key)) continue
    currentKeys.add(key)
    const cell = findNearestFreeCell(targetCol, targetRow, occupied, clean.flow, p.gridSize)
    occupied.add(cellKey(cell.col, cell.row))
    nextPositions[key] = cell
  }

  appendPreservedPositions(nextPositions, occupied, clean.positions, currentKeys)
  return sanitizeDesktopLayout(Object.assign({}, clean, { positions: nextPositions }))
}

/**
 * Remap saved desktop grid positions after renames or moves.
 * Entries renamed within `desktopDir` keep their exact `(col, row)` cell;
 * entries moved out of `desktopDir` release their saved cell.
 */
export function remapDesktopPositions(layout, moves, desktopDir = '') {
  const clean = sanitizeDesktopLayout(layout)
  const pairs = Array.isArray(moves) ? moves : []
  if (pairs.length === 0) return { layout: clean, changed: false }

  const nextPositions = Object.assign({}, clean.positions)
  const dirKey = desktopDir ? desktopItemKey(desktopDir) : ''
  let changed = false

  for (const pair of pairs) {
    if (!pair || !pair.from) continue
    const fromKey = desktopItemKey(pair.from)
    if (!fromKey || !Object.prototype.hasOwnProperty.call(nextPositions, fromKey)) continue
    const pos = nextPositions[fromKey]
    delete nextPositions[fromKey]
    changed = true
    const toPath = String(pair.to || '')
    const toKey = desktopItemKey(toPath)
    if (!toKey) continue
    const staysOnDesktop = !dirKey || desktopItemKey(dirName(toPath)) === dirKey
    if (staysOnDesktop) nextPositions[toKey] = pos
  }

  if (!changed) return { layout: clean, changed: false }
  return {
    layout: sanitizeDesktopLayout(Object.assign({}, clean, { positions: nextPositions })),
    changed: true,
  }
}

/** Remove saved grid positions for deleted desktop paths. */
export function pruneDesktopPositions(layout, removedPaths) {
  const clean = sanitizeDesktopLayout(layout)
  const list = Array.isArray(removedPaths) ? removedPaths : []
  if (list.length === 0) return { layout: clean, changed: false }

  const nextPositions = Object.assign({}, clean.positions)
  let changed = false
  for (const path of list) {
    const key = desktopItemKey(path)
    if (key && Object.prototype.hasOwnProperty.call(nextPositions, key)) {
      delete nextPositions[key]
      changed = true
    }
  }
  if (!changed) return { layout: clean, changed: false }
  return {
    layout: sanitizeDesktopLayout(Object.assign({}, clean, { positions: nextPositions })),
    changed: true,
  }
}

/**
 * Reflow any saved desktop icon positions that fall outside the current
 * primary viewport band (e.g. after zooming desktop icons larger), keeping
 * all in-band custom positions intact and wrapping overflowing items into the
 * first free in-band cells along `layout.flow`.
 */
export function reflowOutOfBandDesktopPositions(entries, layout, gridSize = null) {
  const clean = sanitizeDesktopLayout(layout)
  if (Object.keys(clean.positions).length === 0) return { layout: clean, changed: false }
  const cols = Math.max(1, Math.floor(Number(gridSize && gridSize.cols) || DESKTOP_DEFAULT_COLS))
  const rows = Math.max(1, Math.floor(Number(gridSize && gridSize.rows) || DESKTOP_DEFAULT_ROWS))
  const isOutOfBand = (pos) => (clean.flow === 'horizontal' ? pos.col >= cols : pos.row >= rows)
  const sorted = sortEntries(Array.isArray(entries) ? entries : [], clean.sortKey, clean.sortDir, clean.dirsFirst)
  const occupied = new Set()
  const nextPositions = {}
  const currentKeys = new Set()
  const overflow = []
  let changed = false

  for (const entry of sorted) {
    if (!entry || !entry.path) continue
    const key = desktopItemKey(entry.path)
    if (!key || currentKeys.has(key)) continue
    currentKeys.add(key)
    const saved = clean.positions[key]
    if (saved && !isOutOfBand(saved) && !occupied.has(cellKey(saved.col, saved.row))) {
      occupied.add(cellKey(saved.col, saved.row))
      nextPositions[key] = { col: saved.col, row: saved.row }
    } else if (saved) {
      changed = true
      overflow.push(key)
    }
  }

  if (!changed) return { layout: clean, changed: false }
  for (const key of overflow) {
    const cell = findFirstFreeCell(occupied, clean.flow, { cols, rows })
    occupied.add(cellKey(cell.col, cell.row))
    nextPositions[key] = cell
  }
  appendPreservedPositions(nextPositions, occupied, clean.positions, currentKeys)
  return {
    layout: sanitizeDesktopLayout(Object.assign({}, clean, { positions: nextPositions })),
    changed: true,
  }
}

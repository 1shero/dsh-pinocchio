// Pure window tiling zone detection, integer tile geometry & zero-jump unsnap math.
// Layer 2 module: zero DOM access, zero module-level mutable state.

export const TILE_ZONES = Object.freeze(['left', 'right', 'top', 'tl', 'tr', 'bl', 'br'])
export const TILE_PANEL_FLOOR = 120
export const UNSNAP_DRAG_THRESHOLD = 8
export const FILES_NARROW_THRESHOLD = 380
export const WINDOW_VISIBLE_MARGIN_X = 120
export const WINDOW_VISIBLE_TITLEBAR_H = 38

/**
 * Clamp a dragged window's `(x, y)` allowing partial left, right, and bottom
 * off-canvas overhang while guaranteeing:
 *   - top `y >= 0` (never slides under the topbar);
 *   - bottom keeps at least the 38px titlebar reachable inside the canvas;
 *   - left & right keep at least `min(120px, winW)` reachable inside the canvas.
 */
export function clampWindowDragPosition(rawX, rawY, winW, winH, canvasRect) {
  const cw = Math.max(0, Math.round(Number(canvasRect && (canvasRect.width ?? canvasRect.w)) || 0))
  const ch = Math.max(0, Math.round(Number(canvasRect && (canvasRect.height ?? canvasRect.h)) || 0))
  const w = Math.max(1, Math.round(Number(winW) || 680))
  const keepX = Math.min(WINDOW_VISIBLE_MARGIN_X, w)
  const minX = cw > 0 ? -Math.max(0, w - keepX) : 0
  const maxX = cw > 0 ? Math.max(0, cw - keepX) : Math.max(0, Math.round(Number(rawX) || 0))
  const maxY = ch > 0 ? Math.max(0, ch - WINDOW_VISIBLE_TITLEBAR_H) : Math.max(0, Math.round(Number(rawY) || 0))
  return {
    x: Math.round(Math.max(minX, Math.min(maxX, Number(rawX) || 0))),
    y: Math.round(Math.max(0, Math.min(maxY, Number(rawY) || 0))),
  }
}

/**
 * Evaluate whether the Files panel crossed into or remains in narrow mode
 * (`filesWidth < 380`). Auto-collapse fires ONLY on the `wide -> narrow`
 * transition so subsequent manual clicks can still open floating overlay drawers.
 */
export function evaluateNarrowRailTransition(wasNarrow, filesWidth) {
  const w = Math.round(Number(filesWidth) || 0)
  const isNarrow = w > 0 && w < FILES_NARROW_THRESHOLD
  return {
    isNarrow,
    shouldAutoCollapse: isNarrow && wasNarrow !== true,
    overlayMode: isNarrow,
  }
}

const TILE_ZONE_SET = Object.freeze({
  left: true,
  right: true,
  top: true,
  tl: true,
  tr: true,
  bl: true,
  br: true,
})

const TILE_LABELS = Object.freeze({
  left: '左半屏 50%',
  right: '右半屏 50%',
  top: '最大化',
  tl: '左上四分屏',
  tr: '右上四分屏',
  bl: '左下四分屏',
  br: '右下四分屏',
})

export function isValidTileZone(zone) {
  return typeof zone === 'string' && Object.prototype.hasOwnProperty.call(TILE_ZONE_SET, zone)
}

export function tileZoneShortLabel(zone) {
  if (!isValidTileZone(zone)) return ''
  return TILE_LABELS[zone]
}

/**
 * Generous L-shaped edge & corner capture zones inside `canvasRect`:
 *   - Approaching any corner from EITHER the left/right edge (upper/lower 28%)
 *     OR the top/bottom edge (left/right 16%) snaps cleanly to 1/4 quarter-screen;
 *   - Center top edge -> Maximize ('top');
 *   - Middle left/right edges -> 50% Half-Screen ('left' / 'right').
 */
export function detectSnapZone(clientX, clientY, canvasRect) {
  if (!canvasRect || !(Number(canvasRect.width) > 0) || !(Number(canvasRect.height) > 0)) return null
  const width = Number(canvasRect.width)
  const height = Number(canvasRect.height)
  const lx = Number(clientX) - (Number(canvasRect.left) || 0)
  const ly = Number(clientY) - (Number(canvasRect.top) || 0)
  if (!Number.isFinite(lx) || !Number.isFinite(ly)) return null

  const edgeX = 42
  const topEdge = 28
  const bottomEdge = 44
  const cornerX = Math.max(150, Math.round(width * 0.16))
  const cornerY = Math.max(130, Math.round(height * 0.28))

  if ((lx <= edgeX && ly <= cornerY) || (ly <= topEdge && lx <= cornerX)) return 'tl'
  if ((lx >= width - edgeX && ly <= cornerY) || (ly <= topEdge && lx >= width - cornerX)) return 'tr'
  if ((lx <= edgeX && ly >= height - cornerY) || (ly >= height - bottomEdge && lx <= cornerX)) return 'bl'
  if ((lx >= width - edgeX && ly >= height - cornerY) || (ly >= height - bottomEdge && lx >= width - cornerX)) {
    return 'br'
  }
  if (ly <= topEdge) return 'top'
  if (lx <= edgeX) return 'left'
  if (lx >= width - edgeX) return 'right'
  return null
}

/**
 * Compute integer tile geometry inside `canvasRect` for any valid `TileZone`.
 * Every coordinate (`x, y, w, h`) is strictly rounded to exact integer pixels.
 */
export function computeTileBounds(zone, canvasRect, pad = 8) {
  if (!isValidTileZone(zone) || !canvasRect) return null
  const rawW = Math.round(Number(canvasRect.width) || 0)
  const rawH = Math.round(Number(canvasRect.height) || 0)
  if (rawW <= 0 || rawH <= 0) return null

  const gap = Math.max(0, Math.round(Number(pad) || 0))
  const w = Math.max(240, rawW - gap * 2)
  const h = Math.max(180, rawH - gap * 2)
  const halfW = Math.floor((w - gap) / 2)
  const rightW = w - halfW - gap
  const halfH = Math.floor((h - gap) / 2)
  const bottomH = h - halfH - gap

  if (zone === 'left') {
    return { x: gap, y: gap, w: halfW, h, zone, label: `${TILE_LABELS.left} · ${halfW}px` }
  }
  if (zone === 'right') {
    return { x: gap + halfW + gap, y: gap, w: rightW, h, zone, label: `${TILE_LABELS.right} · ${rightW}px` }
  }
  if (zone === 'top') {
    return { x: gap, y: gap, w, h, zone, label: `${TILE_LABELS.top} · ${w}px` }
  }
  if (zone === 'tl') {
    return { x: gap, y: gap, w: halfW, h: halfH, zone, label: `${TILE_LABELS.tl} · ${halfW}×${halfH}` }
  }
  if (zone === 'tr') {
    return {
      x: gap + halfW + gap,
      y: gap,
      w: rightW,
      h: halfH,
      zone,
      label: `${TILE_LABELS.tr} · ${rightW}×${halfH}`,
    }
  }
  if (zone === 'bl') {
    return {
      x: gap,
      y: gap + halfH + gap,
      w: halfW,
      h: bottomH,
      zone,
      label: `${TILE_LABELS.bl} · ${halfW}×${bottomH}`,
    }
  }
  return {
    x: gap + halfW + gap,
    y: gap + halfH + gap,
    w: rightW,
    h: bottomH,
    zone,
    label: `${TILE_LABELS.br} · ${rightW}×${bottomH}`,
  }
}

/**
 * Restore pre-tile dimensions centered smoothly under the drag pointer so
 * dragging out of a tiled/maximized state never jumps across the canvas.
 */
export function computeUnsnapBounds(win, clientX, clientY, canvasRect) {
  const rect = canvasRect || { left: 0, top: 0, width: 1440, height: 860 }
  const restore = win && win.restore && typeof win.restore === 'object' ? win.restore : null
  const canvasW = Math.max(360, Math.round(Number(rect.width) || 1440))
  const canvasH = Math.max(220, Math.round(Number(rect.height) || 860))
  const w = Math.min(canvasW - 8, Math.max(360, Math.round(Number(restore && restore.w) || 680)))
  const h = Math.min(canvasH - 8, Math.max(220, Math.round(Number(restore && restore.h) || 460)))
  const localX = Math.round(Number(clientX) - (Number(rect.left) || 0))
  const localY = Math.round(Number(clientY) - (Number(rect.top) || 0))
  const pos = clampWindowDragPosition(Math.round(localX - w / 2), Math.round(localY - 16), w, h, {
    width: canvasW,
    height: canvasH,
  })
  return { x: pos.x, y: pos.y, w, h }
}

/**
 * Deterministic left-to-right layered DAG layout for the Detective Evidence Board.
 *
 * - Upstream sources sit on the left; `★ Origin` sits on the rightmost column
 * - Guarantees zero bounding-box overlap among auto-positioned cards
 * - Strictly preserves user-dragged manual coordinates (`posManual === true`)
 * - Computes smooth horizontal cubic bezier SVG paths & breadcrumb paths to origin
 *
 * Zero module-level mutable state.
 */

export const UPSTREAM_CARD_WIDTH = 224
export const UPSTREAM_CARD_HEIGHT = 86
export const UPSTREAM_COL_GAP = 86
export const UPSTREAM_ROW_GAP = 26
export const UPSTREAM_CANVAS_PAD_X = 56
export const UPSTREAM_CANVAS_PAD_Y = 48

function isFiniteCoord(v) {
  return v !== null && v !== undefined && Number.isFinite(Number(v))
}

/**
 * Compute layered `(x, y)` coordinates for every node.
 * Depth 0 (`origin`) goes to the rightmost column (`maxDepth`); depth `d` goes to
 * column `maxDepth - d` so upstream tributaries flow left -> right into the origin.
 */
export function computeLayeredLayout(nodes = [], edges = [], options = {}) {
  const list = Array.isArray(nodes) ? nodes.filter(Boolean) : []
  const edgeList = Array.isArray(edges) ? edges.filter(Boolean) : []
  const originNodeId = String(options.originNodeId || 'origin')
  const forceAuto = Boolean(options.forceAuto)
  const cardW = Number(options.cardWidth) || UPSTREAM_CARD_WIDTH
  const cardH = Number(options.cardHeight) || UPSTREAM_CARD_HEIGHT
  const colGap = Number(options.colGap) || UPSTREAM_COL_GAP
  const rowGap = Number(options.rowGap) || UPSTREAM_ROW_GAP
  const padX = Number(options.padX) || UPSTREAM_CANVAS_PAD_X
  const padY = Number(options.padY) || UPSTREAM_CANVAS_PAD_Y

  if (list.length === 0) {
    return { positions: {}, width: 640, height: 360, maxDepth: 0 }
  }

  // Derive consistent depths from edges when needed (BFS upstream from origin).
  const byId = new Map(list.map((n) => [n.nodeId, n]))
  const incomingByTarget = new Map()
  for (const e of edgeList) {
    if (!e || !e.fromNodeId || !e.toNodeId) continue
    if (!incomingByTarget.has(e.toNodeId)) incomingByTarget.set(e.toNodeId, [])
    incomingByTarget.get(e.toNodeId).push(e.fromNodeId)
  }

  const derivedDepth = new Map()
  if (byId.has(originNodeId)) {
    derivedDepth.set(originNodeId, 0)
    const queue = [originNodeId]
    while (queue.length > 0) {
      const cur = queue.shift()
      const d = derivedDepth.get(cur) || 0
      for (const upId of incomingByTarget.get(cur) || []) {
        if (!byId.has(upId)) continue
        if (!derivedDepth.has(upId)) {
          derivedDepth.set(upId, d + 1)
          queue.push(upId)
        }
      }
    }
  }

  let maxDepth = 0
  const effectiveDepth = new Map()
  for (const n of list) {
    const d =
      n.nodeId === originNodeId
        ? 0
        : derivedDepth.has(n.nodeId)
          ? derivedDepth.get(n.nodeId)
          : Math.max(1, Math.round(Number(n.depth) || 1))
    effectiveDepth.set(n.nodeId, d)
    if (d > maxDepth) maxDepth = d
  }

  // Group auto-positioned nodes by column (`col = maxDepth - depth`, left=0 .. right=maxDepth).
  const columns = new Map()
  for (const n of list) {
    if (!forceAuto && n.posManual && isFiniteCoord(n.posX) && isFiniteCoord(n.posY)) continue
    const d = effectiveDepth.get(n.nodeId) || 0
    const col = Math.max(0, maxDepth - d)
    if (!columns.has(col)) columns.set(col, [])
    columns.get(col).push(n)
  }

  // Order nodes inside each column stably (by first downstream target's order, then createdAt/nodeId)
  // so edges minimize crossings.
  const orderScore = new Map()
  const positions = {}
  const maxColCount = Math.max(1, ...Array.from(columns.values()).map((colNodes) => colNodes.length))
  const totalBlockHeight = maxColCount * cardH + Math.max(0, maxColCount - 1) * rowGap

  // Place columns from right (origin) to left (deepest upstream) so upstream nodes align near their downstream targets.
  for (let col = maxDepth; col >= 0; col -= 1) {
    const colNodes = columns.get(col) || []
    if (colNodes.length === 0) continue

    colNodes.sort((a, b) => {
      const scoreOf = (node) => {
        const outs = edgeList.filter((e) => e.fromNodeId === node.nodeId && orderScore.has(e.toNodeId))
        if (outs.length > 0) {
          const sum = outs.reduce((acc, e) => acc + orderScore.get(e.toNodeId), 0)
          return sum / outs.length
        }
        return 0
      }
      const sa = scoreOf(a)
      const sb = scoreOf(b)
      if (sa !== sb) return sa - sb
      return (a.createdAt || 0) - (b.createdAt || 0) || String(a.nodeId).localeCompare(String(b.nodeId))
    })

    const colHeight = colNodes.length * cardH + Math.max(0, colNodes.length - 1) * rowGap
    const startY = padY + Math.max(0, Math.round((totalBlockHeight - colHeight) / 2))
    const x = padX + col * (cardW + colGap)

    colNodes.forEach((node, idx) => {
      const y = startY + idx * (cardH + rowGap)
      positions[node.nodeId] = { x, y, width: cardW, height: cardH }
      orderScore.set(node.nodeId, y + cardH / 2)
    })
  }

  // Overlay preserved manual coordinates verbatim.
  for (const n of list) {
    if (!forceAuto && n.posManual && isFiniteCoord(n.posX) && isFiniteCoord(n.posY)) {
      positions[n.nodeId] = {
        x: Number(n.posX),
        y: Number(n.posY),
        width: cardW,
        height: cardH,
      }
    }
  }

  let maxRight = padX * 2 + cardW
  let maxBottom = padY * 2 + cardH
  for (const rect of Object.values(positions)) {
    maxRight = Math.max(maxRight, rect.x + rect.width + padX)
    maxBottom = Math.max(maxBottom, rect.y + rect.height + padY)
  }

  return {
    positions,
    width: Math.max(720, Math.round(maxRight)),
    height: Math.max(420, Math.round(maxBottom)),
    maxDepth,
  }
}

/** Smooth horizontal cubic bezier connecting upstream card right-edge -> downstream card left-edge. */
export function computeEdgeBezier(fromRect, toRect) {
  if (!fromRect || !toRect) return { d: '', mx: 0, my: 0 }
  const fromCenterX = fromRect.x + fromRect.width / 2
  const toCenterX = toRect.x + toRect.width / 2
  const leftToRight = fromCenterX <= toCenterX
  const x1 = leftToRight ? fromRect.x + fromRect.width : fromRect.x
  const y1 = fromRect.y + fromRect.height / 2
  const x2 = leftToRight ? toRect.x : toRect.x + toRect.width
  const y2 = toRect.y + toRect.height / 2
  const dx = Math.max(36, Math.abs(x2 - x1) * 0.48)
  const cx1 = leftToRight ? x1 + dx : x1 - dx
  const cx2 = leftToRight ? x2 - dx : x2 + dx
  const d = `M ${Math.round(x1)} ${Math.round(y1)} C ${Math.round(cx1)} ${Math.round(y1)}, ${Math.round(cx2)} ${Math.round(y2)}, ${Math.round(x2)} ${Math.round(y2)}`
  const mx = Math.round((x1 + x2) / 2)
  const my = Math.round((y1 + y2) / 2)
  return { d, mx, my, x1, y1, x2, y2 }
}

/**
 * Trace shortest path from `originNodeId` upstream to `currentNodeId`, returning
 * `[originNode, ..., currentNode]` for the pinned Focus View breadcrumb.
 */
export function buildPathToOrigin(nodes = [], edges = [], originNodeId = 'origin', currentNodeId = '') {
  const byId = new Map((Array.isArray(nodes) ? nodes : []).filter(Boolean).map((n) => [n.nodeId, n]))
  const origin = byId.get(originNodeId) || null
  const current = byId.get(currentNodeId) || origin
  if (!current) return []
  if (!origin || current.nodeId === origin.nodeId) return [current]

  // Edge direction is fromNodeId (upstream) -> toNodeId (downstream).
  // Walk upstream from origin via incoming edges to reach currentNodeId cleanly.
  const upstreamAdj = new Map()
  for (const e of Array.isArray(edges) ? edges : []) {
    if (!e || !e.fromNodeId || !e.toNodeId) continue
    if (!upstreamAdj.has(e.toNodeId)) upstreamAdj.set(e.toNodeId, [])
    upstreamAdj.get(e.toNodeId).push(e.fromNodeId)
  }

  const visited = new Set([origin.nodeId])
  const parentOf = new Map()
  const queue = [origin.nodeId]
  let found = false
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === current.nodeId) {
      found = true
      break
    }
    for (const next of upstreamAdj.get(cur) || []) {
      if (visited.has(next) || !byId.has(next)) continue
      visited.add(next)
      parentOf.set(next, cur)
      queue.push(next)
    }
  }

  if (!found) return [origin, current]
  const pathIds = []
  let walk = current.nodeId
  const guardSet = new Set()
  while (walk && !guardSet.has(walk)) {
    guardSet.add(walk)
    pathIds.push(walk)
    if (walk === origin.nodeId) break
    walk = parentOf.get(walk) || ''
  }
  pathIds.reverse()
  return pathIds.map((id) => byId.get(id)).filter(Boolean)
}

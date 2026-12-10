/**
 * Spatial Evidence Wall layout, straight pin-to-pin cord router & graph visibility engine.
 *
 * - Disjoint planar-sector radial layout (`mode: 'radial'`): Origin anchored at `(0, 0)`,
 *   Depth-1 hubs distributed across `[-62°, +242°]` (skipping dead-north `[-118°, -62°]`),
 *   each Depth-1 branch owns a strictly disjoint angular wedge so sibling branches never cross.
 * - Balanced two-wing layout (`mode: 'wings'`) & classic left->right layered DAG (`mode: 'layered'`).
 * - Incremental outward placement (`placeNewNodesIncrementally`) keeps existing cards rock-steady.
 * - Pure straight taut cords (`M x1 y1 L x2 y2`) connecting single top-center color dots with
 *   stepped-back directional arrowheads and overlap-free capsule label placement.
 * - Visibility engine supporting collapsed branches, individual/global known-clue dimming & hiding,
 *   parent-click Peek Reveal, and synthetic dashed bridge cords for hidden intermediate known nodes.
 *
 * Zero module-level mutable state.
 */
import { filterVisibleBoardGraph } from './format.js'

export const UPSTREAM_CARD_WIDTH = 224
export const UPSTREAM_CARD_HEIGHT = 86
export const UPSTREAM_COL_GAP = 86
export const UPSTREAM_ROW_GAP = 26
export const UPSTREAM_CANVAS_PAD_X = 56
export const UPSTREAM_CANVAS_PAD_Y = 48

export const UPSTREAM_TIER_WIDTHS = Object.freeze({
  0: 268,
  1: 240,
  2: 212,
})

const DEG = Math.PI / 180

function isFiniteCoord(v) {
  return v !== null && v !== undefined && Number.isFinite(Number(v))
}

function normAngle(a) {
  let r = a
  while (r > Math.PI) r -= Math.PI * 2
  while (r <= -Math.PI) r += Math.PI * 2
  return r
}

function avoidDeadNorth(angle, preferSign = 0) {
  const a = normAngle(angle)
  const north = -Math.PI / 2
  const halfCone = 27 * DEG
  const diff = normAngle(a - north)
  if (Math.abs(diff) < halfCone) {
    const side = preferSign !== 0 ? Math.sign(preferSign) : diff >= 0 ? 1 : -1
    return normAngle(north + side * halfCone)
  }
  return a
}

function clampAngleToWedge(angle, wedge) {
  if (!wedge) return angle
  const pad = 3 * DEG
  const lo = wedge.start + pad
  const hi = wedge.end - pad
  if (lo >= hi) return (wedge.start + wedge.end) / 2
  const mid = (wedge.start + wedge.end) / 2
  let a = angle
  while (a - mid > Math.PI) a -= Math.PI * 2
  while (a - mid < -Math.PI) a += Math.PI * 2
  return Math.max(lo, Math.min(hi, a))
}

export function tierOfDepth(depth) {
  const d = Math.round(Number(depth) || 0)
  if (d <= 0) return 0
  if (d === 1) return 1
  return 2
}

export function estimateCardSize(node, depth) {
  const d = depth !== undefined ? depth : node && node.kind === 'origin' ? 0 : (node && node.depth) || 1
  const tier = tierOfDepth(d)
  const width = UPSTREAM_TIER_WIDTHS[tier] || UPSTREAM_TIER_WIDTHS[2]
  const briefLen = String((node && (node.brief35 || node.summary150)) || '').length
  const charsPerLine = tier === 0 ? 17 : tier === 1 ? 15 : 13
  const briefLines = briefLen > charsPerLine ? 2 : 1
  let height = (tier === 0 ? 56 : tier === 1 ? 52 : 48) + briefLines * 20
  if (node && node.sourceVerified && node.sourcePath) height += 29
  return { width, height: Math.max(92, height) }
}

function resolveNodeSize(node, depth, nodeSizes) {
  const est = estimateCardSize(node, depth)
  const measured = nodeSizes && node ? nodeSizes[node.nodeId] : null
  const rawH =
    typeof measured === 'number' ? measured : measured && typeof measured === 'object' ? measured.height : NaN
  if (Number.isFinite(Number(rawH)) && Number(rawH) > 20) {
    return { width: est.width, height: Math.max(est.height, Math.round(Number(rawH))) }
  }
  return est
}

export function pinCenterOfRect(rect) {
  return { x: rect.x + rect.width / 2, y: rect.y }
}

export function rectsOverlap(a, b, pad = 0) {
  return (
    a.x < b.x + b.width + pad && a.x + a.width + pad > b.x && a.y < b.y + b.height + pad && a.y + a.height + pad > b.y
  )
}

export function segmentsIntersect(p1, p2, p3, p4) {
  const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
  const d1 = cross(p3, p4, p1)
  const d2 = cross(p3, p4, p2)
  const d3 = cross(p1, p2, p3)
  const d4 = cross(p1, p2, p4)
  return (
    ((d1 > 1e-3 && d2 < -1e-3) || (d1 < -1e-3 && d2 > 1e-3)) && ((d3 > 1e-3 && d4 < -1e-3) || (d3 < -1e-3 && d4 > 1e-3))
  )
}

function segmentHitsRect(a, b, r, pad = 6) {
  const left = r.x - pad
  const right = r.x + r.width + pad
  const top = r.y - pad
  const bottom = r.y + r.height + pad
  const steps = 12
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps
    const x = a.x + (b.x - a.x) * t
    const y = a.y + (b.y - a.y) * t
    if (x >= left && x <= right && y >= top && y <= bottom) return true
  }
  return false
}

export function buildUpstreamSpanningTree(nodes = [], edges = [], originNodeId = 'origin') {
  const list = Array.isArray(nodes) ? nodes.filter(Boolean) : []
  const edgeList = Array.isArray(edges) ? edges.filter(Boolean) : []
  const byId = new Map(list.map((n) => [n.nodeId, n]))
  const incoming = new Map()
  for (const e of edgeList) {
    if (!e.fromNodeId || !e.toNodeId || !byId.has(e.fromNodeId) || !byId.has(e.toNodeId)) continue
    if (!incoming.has(e.toNodeId)) incoming.set(e.toNodeId, [])
    incoming.get(e.toNodeId).push(e.fromNodeId)
  }

  const parentOf = new Map()
  const childrenOf = new Map(list.map((n) => [n.nodeId, []]))
  const depthOf = new Map()
  const rootId = byId.has(originNodeId) ? originNodeId : list[0] ? list[0].nodeId : originNodeId

  if (byId.has(rootId)) {
    depthOf.set(rootId, 0)
    const queue = [rootId]
    while (queue.length > 0) {
      const cur = queue.shift()
      const d = depthOf.get(cur) || 0
      for (const upId of incoming.get(cur) || []) {
        if (!depthOf.has(upId)) {
          depthOf.set(upId, d + 1)
          parentOf.set(upId, cur)
          childrenOf.get(cur).push(upId)
          queue.push(upId)
        }
      }
    }
  }

  for (const n of list) {
    if (!depthOf.has(n.nodeId)) {
      const fallbackDepth = n.nodeId === rootId ? 0 : Math.max(1, Math.round(Number(n.depth) || 1))
      depthOf.set(n.nodeId, fallbackDepth)
      if (n.nodeId !== rootId && byId.has(rootId)) {
        parentOf.set(n.nodeId, rootId)
        childrenOf.get(rootId).push(n.nodeId)
      }
    }
  }

  return { byId, parentOf, childrenOf, depthOf, rootId }
}

function resolveCollisions(positions, fixedSet, originId, gapX = 48, gapY = 44, maxIter = 85, wedgeByNode = null) {
  const ids = Object.keys(positions)
  const oRect = positions[originId] || { x: 0, y: 0, width: UPSTREAM_TIER_WIDTHS[0], height: 112 }
  const ocx = oRect.x + oRect.width / 2
  const ocy = oRect.y + oRect.height / 2

  const enforceWedge = (id) => {
    if (!wedgeByNode || fixedSet.has(id)) return
    const w = wedgeByNode.get(id)
    if (!w) return
    const r = positions[id]
    const cx = r.x + r.width / 2
    const cy = r.y + r.height / 2
    const dx = cx - ocx
    const dy = cy - ocy
    const dist = Math.hypot(dx, dy)
    if (dist < 40) return
    const rawA = Math.atan2(dy, dx)
    const clampedA = clampAngleToWedge(rawA, w)
    if (Math.abs(normAngle(clampedA - rawA)) > 0.008) {
      const nextDist = dist + 14
      r.x = ocx + Math.cos(clampedA) * nextDist - r.width / 2
      r.y = ocy + Math.sin(clampedA) * nextDist - r.height / 2
    }
  }

  for (let iter = 0; iter < maxIter; iter += 1) {
    let moved = false
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        const idA = ids[i]
        const idB = ids[j]
        const a = positions[idA]
        const b = positions[idB]
        const fixA = fixedSet.has(idA)
        const fixB = fixedSet.has(idB)
        if (fixA && fixB) continue

        const acx = a.x + a.width / 2
        const acy = a.y + a.height / 2
        const bcx = b.x + b.width / 2
        const bcy = b.y + b.height / 2
        const dx = bcx - acx
        const dy = bcy - acy
        const minDx = (a.width + b.width) / 2 + gapX
        const minDy = (a.height + b.height) / 2 + gapY
        const penX = minDx - Math.abs(dx)
        const penY = minDy - Math.abs(dy)
        if (penX <= 0 || penY <= 0) continue

        moved = true
        const wAObj = wedgeByNode && wedgeByNode.get(idA)
        const wBObj = wedgeByNode && wedgeByNode.get(idB)
        const crossBranch = Boolean(wAObj && wBObj && wAObj.branchId !== wBObj.branchId)

        let pushX = 0
        let pushY = 0
        if (penX < penY) {
          const dir = dx === 0 ? (bcx >= ocx ? 1 : -1) : Math.sign(dx)
          pushX = dir * (penX + 2)
        } else {
          const dir = dy === 0 ? (bcy >= ocy ? 1 : -1) : Math.sign(dy)
          pushY = dir * (penY + 2)
        }

        if (fixA) {
          b.x += pushX
          b.y += pushY
        } else if (fixB) {
          a.x -= pushX
          a.y -= pushY
        } else {
          const distA = Math.hypot(acx - ocx, acy - ocy)
          const distB = Math.hypot(bcx - ocx, bcy - ocy)
          const wA = distA > distB ? 0.62 : 0.38
          a.x -= pushX * wA
          a.y -= pushY * wA
          b.x += pushX * (1 - wA)
          b.y += pushY * (1 - wA)
          if (crossBranch) {
            const ra = Math.hypot(a.x + a.width / 2 - ocx, a.y + a.height / 2 - ocy) || 1
            const rb = Math.hypot(b.x + b.width / 2 - ocx, b.y + b.height / 2 - ocy) || 1
            a.x += ((a.x + a.width / 2 - ocx) / ra) * 8
            a.y += ((a.y + a.height / 2 - ocy) / ra) * 8
            b.x += ((b.x + b.width / 2 - ocx) / rb) * 8
            b.y += ((b.y + b.height / 2 - ocy) / rb) * 8
          }
        }
        enforceWedge(idA)
        enforceWedge(idB)
      }
    }
    if (!moved) break
  }

  for (const id of ids) {
    positions[id].x = Math.round(positions[id].x)
    positions[id].y = Math.round(positions[id].y)
  }
}

/**
 * Compute spatial Evidence Wall coordinates (`mode: 'radial' | 'wings' | 'layered'`).
 * When `forceAuto` is false, preserves nodes that already have finite persisted coordinates
 * (or `posManual === true`) and only places unpositioned nodes incrementally.
 */
export function computeBoardLayout(nodes = [], edges = [], options = {}) {
  const list = Array.isArray(nodes) ? nodes.filter(Boolean) : []
  const edgeList = Array.isArray(edges) ? edges.filter(Boolean) : []
  const originNodeId = String(options.originNodeId || 'origin')
  const mode = options.mode === 'wings' || options.mode === 'layered' ? options.mode : 'radial'
  const forceAuto = Boolean(options.forceAuto)
  const nodeSizes = options.nodeSizes && typeof options.nodeSizes === 'object' ? options.nodeSizes : null

  if (list.length === 0) {
    return {
      positions: {},
      depthOf: new Map(),
      parentOf: new Map(),
      childrenOf: new Map(),
      width: 720,
      height: 420,
      maxDepth: 0,
    }
  }

  const tree = buildUpstreamSpanningTree(list, edgeList, originNodeId)
  const { byId, parentOf, childrenOf, depthOf, rootId } = tree
  const maxDepth = Math.max(0, ...Array.from(depthOf.values()))

  // If NOT forceAuto and at least one node already has finite persisted coordinates,
  // honor existing coordinates across ALL modes (including `layered`) and only place missing nodes!
  if (!forceAuto) {
    const existing = {}
    const missing = []
    for (const n of list) {
      const d = depthOf.get(n.nodeId) || 0
      const sz = resolveNodeSize(n, d, nodeSizes)
      if (isFiniteCoord(n.posX) && isFiniteCoord(n.posY)) {
        existing[n.nodeId] = { x: Number(n.posX), y: Number(n.posY), width: sz.width, height: sz.height }
      } else {
        missing.push(n.nodeId)
      }
    }
    if (Object.keys(existing).length > 0) {
      let positions = existing
      if (missing.length > 0) {
        const byParent = new Map()
        for (const id of missing) {
          const pId = parentOf.get(id) || rootId
          if (!byParent.has(pId)) byParent.set(pId, [])
          byParent.get(pId).push(id)
        }
        for (const [pId, childIds] of byParent.entries()) {
          positions = placeNewNodesIncrementally(list, edgeList, positions, childIds, pId, {
            originNodeId: rootId,
            nodeSizes,
          })
        }
      }
      return finalizeBoardBounds(positions, depthOf, parentOf, childrenOf, maxDepth)
    }
  }

  if (mode === 'layered') {
    const legacy = computeLayeredLayout(list, edgeList, options)
    const positions = {}
    for (const n of list) {
      const r = legacy.positions[n.nodeId]
      if (!r) continue
      const sz = resolveNodeSize(n, depthOf.get(n.nodeId) || n.depth, nodeSizes)
      positions[n.nodeId] = { x: r.x, y: r.y, width: sz.width, height: sz.height }
    }
    resolveCollisions(positions, new Set([rootId]), rootId, 34, 30, 50)
    return finalizeBoardBounds(positions, depthOf, parentOf, childrenOf, maxDepth)
  }

  // Full weighted layout (`radial` or `wings`)
  const weightOf = new Map()
  const calcWeight = (id) => {
    const kids = childrenOf.get(id) || []
    if (kids.length === 0) {
      weightOf.set(id, 1)
      return 1
    }
    let sum = 0
    for (const k of kids) sum += calcWeight(k)
    const w = Math.max(1, sum)
    weightOf.set(id, w)
    return w
  }
  calcWeight(rootId)

  const positions = {}
  const oNode = byId.get(rootId)
  const oSz = resolveNodeSize(oNode, 0, nodeSizes)
  positions[rootId] = {
    x: Math.round(-oSz.width / 2),
    y: Math.round(-oSz.height / 2),
    width: oSz.width,
    height: oSz.height,
  }

  const d1 = childrenOf.get(rootId) || []

  if (mode === 'wings') {
    const sorted = d1.slice().sort((a, b) => (weightOf.get(b) || 1) - (weightOf.get(a) || 1))
    const leftWing = []
    const rightWing = []
    let lw = 0
    let rw = 0
    for (const id of sorted) {
      const w = weightOf.get(id) || 1
      if (lw <= rw) {
        leftWing.push(id)
        lw += w
      } else {
        rightWing.push(id)
        rw += w
      }
    }
    const ROW_GAP = 36
    const BRANCH_GAP = 56
    const TRUNK_GAP = 148
    const TWIG_GAP = 104
    const subtreeHeight = (id, d) => {
      const sz = resolveNodeSize(byId.get(id), d, nodeSizes)
      const kids = childrenOf.get(id) || []
      if (kids.length === 0) return sz.height
      let sum = 0
      kids.forEach((k, idx) => {
        sum += subtreeHeight(k, d + 1) + (idx > 0 ? ROW_GAP : 0)
      })
      return Math.max(sz.height, sum)
    }
    const placeWing = (wingIds, dir) => {
      if (wingIds.length === 0) return
      const heights = wingIds.map((id) => subtreeHeight(id, 1))
      const totalH = heights.reduce((a, b) => a + b, 0) + Math.max(0, wingIds.length - 1) * BRANCH_GAP
      let curY = -totalH / 2
      const placeBranch = (id, depth, topY, availH, parentEdgeX) => {
        const sz = resolveNodeSize(byId.get(id), depth, nodeSizes)
        const gap = depth === 1 ? TRUNK_GAP : TWIG_GAP
        const x = dir < 0 ? parentEdgeX - gap - sz.width : parentEdgeX + gap
        const y = Math.round(topY + (availH - sz.height) / 2)
        positions[id] = { x: Math.round(x), y, width: sz.width, height: sz.height }
        const kids = childrenOf.get(id) || []
        if (kids.length === 0) return
        const kHeights = kids.map((k) => subtreeHeight(k, depth + 1))
        const kTotal = kHeights.reduce((a, b) => a + b, 0) + Math.max(0, kids.length - 1) * ROW_GAP
        let ky = topY + (availH - kTotal) / 2
        const nextAnchorX = dir < 0 ? x : x + sz.width
        kids.forEach((kid, idx) => {
          placeBranch(kid, depth + 1, ky, kHeights[idx], nextAnchorX)
          ky += kHeights[idx] + ROW_GAP
        })
      }
      wingIds.forEach((id, idx) => {
        placeBranch(id, 1, curY, heights[idx], dir < 0 ? -oSz.width / 2 : oSz.width / 2)
        curY += heights[idx] + BRANCH_GAP
      })
    }
    placeWing(leftWing, -1)
    placeWing(rightWing, 1)
    resolveCollisions(positions, new Set([rootId]), rootId, 38, 34, 45)
    return finalizeBoardBounds(positions, depthOf, parentOf, childrenOf, maxDepth)
  }

  // Mode: 'radial' — Disjoint Planar-Sector Partitioning around [-62° .. +242°] (skips dead-north [-118°, -62°])
  const wedgeByNode = new Map()
  if (d1.length > 0) {
    const heavies = d1
      .filter((id) => (childrenOf.get(id) || []).length > 0)
      .sort((a, b) => (weightOf.get(b) || 1) - (weightOf.get(a) || 1))
    const leaves = d1.filter((id) => (childrenOf.get(id) || []).length === 0)
    const ringOrder = []
    const maxLen = Math.max(heavies.length, leaves.length)
    for (let i = 0; i < maxLen; i += 1) {
      if (i < heavies.length) ringOrder.push(heavies[i])
      if (i < leaves.length) ringOrder.push(leaves[i])
    }

    const ARC_START = -62 * DEG
    const ARC_END = 242 * DEG
    const GAP_RAD = ringOrder.length > 1 ? 10 * DEG : 0
    const availArc = ARC_END - ARC_START - GAP_RAD * Math.max(0, ringOrder.length - 1)
    const demandOf = (id) => {
      const kids = (childrenOf.get(id) || []).length
      return kids === 0 ? 1.0 : 1.7 + Math.pow(weightOf.get(id) || 1, 0.85) * 0.95
    }
    const totalDemand = ringOrder.reduce((acc, id) => acc + demandOf(id), 0)

    let cursor = ARC_START
    const branchWedges = new Map()
    ringOrder.forEach((id, idx) => {
      const span = (demandOf(id) / totalDemand) * availArc
      const wStart = cursor
      const wEnd = cursor + span
      branchWedges.set(id, { branchId: id, start: wStart, end: wEnd, mid: (wStart + wEnd) / 2 })
      cursor = wEnd + (idx < ringOrder.length - 1 ? GAP_RAD : 0)
    })

    const placeSubtreeInWedge = (parentId, branchWedge, depth, parentRx, parentRy) => {
      const kids = childrenOf.get(parentId) || []
      if (kids.length === 0) return
      const pRect = positions[parentId]
      const pcx = pRect.x + pRect.width / 2
      const pcy = pRect.y + pRect.height / 2

      const innerPad = Math.min(6 * DEG, (branchWedge.end - branchWedge.start) * 0.08)
      const subStart = branchWedge.start + innerPad
      const subEnd = branchWedge.end - innerPad
      const kidWeights = kids.map((k) => Math.max(1, weightOf.get(k) || 1))
      const kwSum = kidWeights.reduce((a, b) => a + b, 0)

      let subCursor = subStart
      kids.forEach((kidId, idx) => {
        const kSpan = ((subEnd - subStart) * kidWeights[idx]) / kwSum
        const kStart = subCursor
        const kEnd = subCursor + kSpan
        subCursor = kEnd
        let kMid = (kStart + kEnd) / 2
        const north = -Math.PI / 2
        if (Math.abs(normAngle(kMid - north)) < 22 * DEG) {
          kMid = clampAngleToWedge(kMid >= north ? north + 22 * DEG : north - 22 * DEG, { start: kStart, end: kEnd })
        }

        const kSz = resolveNodeSize(byId.get(kidId), depth, nodeSizes)
        const stagger = kids.length >= 4 ? (idx % 2 === 0 ? -10 : 30) : kids.length === 3 && idx === 1 ? 24 : 0
        const rx = parentRx + 310 + stagger
        const ry = parentRy + 205 + stagger * 0.72
        let kcx = Math.cos(kMid) * rx
        let kcy = Math.sin(kMid) * ry

        const distFromParent = Math.hypot(kcx - pcx, kcy - pcy)
        if (distFromParent < 270) {
          const boost = 270 / Math.max(40, distFromParent)
          kcx = pcx + (kcx - pcx) * boost
          kcy = pcy + (kcy - pcy) * boost
        }

        positions[kidId] = {
          x: Math.round(kcx - kSz.width / 2),
          y: Math.round(kcy - kSz.height / 2),
          width: kSz.width,
          height: kSz.height,
        }
        const childWedge = { branchId: branchWedge.branchId, start: kStart, end: kEnd, mid: kMid }
        wedgeByNode.set(kidId, childWedge)
        placeSubtreeInWedge(kidId, childWedge, depth + 1, rx, ry)
      })
    }

    for (const id of ringOrder) {
      const w = branchWedges.get(id)
      const sz = resolveNodeSize(byId.get(id), 1, nodeSizes)
      const hasKids = (childrenOf.get(id) || []).length > 0
      const trunkRx = hasKids ? 430 : 340
      const trunkRy = hasKids ? 280 : 225
      positions[id] = {
        x: Math.round(Math.cos(w.mid) * trunkRx - sz.width / 2),
        y: Math.round(Math.sin(w.mid) * trunkRy - sz.height / 2),
        width: sz.width,
        height: sz.height,
      }
      wedgeByNode.set(id, w)
      placeSubtreeInWedge(id, w, 2, trunkRx, trunkRy)
    }
  }

  resolveCollisions(positions, new Set([rootId]), rootId, 48, 44, 90, wedgeByNode)

  // Post-layout tangential edge-card clearance pass so Depth-2 straight cords avoid skimming sibling cards
  const clampRectToWedge = (nodeId) => {
    const w = wedgeByNode.get(nodeId)
    const r = positions[nodeId]
    if (!w || !r) return
    const cx = r.x + r.width / 2
    const cy = r.y + r.height / 2
    const dist = Math.hypot(cx, cy)
    if (dist < 40) return
    const rawA = Math.atan2(cy, cx)
    const clampedA = clampAngleToWedge(rawA, w)
    if (Math.abs(normAngle(clampedA - rawA)) > 0.008) {
      const nextDist = dist + 14
      r.x = Math.round(Math.cos(clampedA) * nextDist - r.width / 2)
      r.y = Math.round(Math.sin(clampedA) * nextDist - r.height / 2)
    }
  }

  const treeEdges = []
  for (const [childId, pId] of parentOf.entries()) {
    if (positions[childId] && positions[pId]) treeEdges.push({ fromNodeId: childId, toNodeId: pId })
  }
  for (let pass = 0; pass < 3; pass += 1) {
    let adjusted = false
    for (const te of treeEdges) {
      if ((depthOf.get(te.fromNodeId) || 0) < 2) continue
      const p1 = pinCenterOfRect(positions[te.fromNodeId])
      const p2 = pinCenterOfRect(positions[te.toNodeId])
      for (const other of list) {
        if (other.nodeId === te.fromNodeId || other.nodeId === te.toNodeId || !positions[other.nodeId]) continue
        if (segmentHitsRect(p1, p2, positions[other.nodeId], 6)) {
          const r = positions[te.fromNodeId]
          const oR = positions[other.nodeId]
          const dx = p1.x - p2.x
          const dy = p1.y - p2.y
          const len = Math.hypot(dx, dy) || 1
          const nx = -dy / len
          const ny = dx / len
          const ocx = oR.x + oR.width / 2
          const ocy = oR.y + oR.height / 2
          const side = (ocx - p2.x) * nx + (ocy - p2.y) * ny >= 0 ? -1 : 1
          r.x = Math.round(r.x + nx * side * 46)
          r.y = Math.round(r.y + ny * side * 46)
          clampRectToWedge(te.fromNodeId)
          adjusted = true
          break
        }
      }
    }
    if (!adjusted) break
    resolveCollisions(positions, new Set([rootId]), rootId, 46, 42, 40, wedgeByNode)
  }
  // Final wedge enforcement pass guaranteeing zero dead-north cone leaks even on 40+ node dense trees
  for (const id of Object.keys(positions)) {
    if (id !== rootId) clampRectToWedge(id)
  }
  resolveCollisions(positions, new Set([rootId]), rootId, 44, 40, 35, wedgeByNode)

  return finalizeBoardBounds(positions, depthOf, parentOf, childrenOf, maxDepth)
}

function finalizeBoardBounds(positions, depthOf, parentOf, childrenOf, maxDepth) {
  let maxRight = 720
  let maxBottom = 420
  for (const rect of Object.values(positions)) {
    maxRight = Math.max(maxRight, rect.x + rect.width + 80)
    maxBottom = Math.max(maxBottom, rect.y + rect.height + 80)
  }
  return {
    positions,
    depthOf,
    parentOf,
    childrenOf,
    width: Math.max(720, Math.round(maxRight)),
    height: Math.max(420, Math.round(maxBottom)),
    maxDepth,
  }
}

/**
 * Incrementally place newly added nodes outward from `parentNodeId` inside a safe angular wedge
 * while keeping every already-positioned card strictly fixed.
 */
export function placeNewNodesIncrementally(
  allNodes = [],
  allEdges = [],
  existingPositions = {},
  newNodeIds = [],
  parentNodeId = 'origin',
  options = {},
) {
  const list = Array.isArray(allNodes) ? allNodes.filter(Boolean) : []
  const edgeList = Array.isArray(allEdges) ? allEdges.filter(Boolean) : []
  const originNodeId = String(options.originNodeId || 'origin')
  const nodeSizes = options.nodeSizes && typeof options.nodeSizes === 'object' ? options.nodeSizes : null
  const { depthOf, childrenOf } = buildUpstreamSpanningTree(list, edgeList, originNodeId)

  const nextPos = {}
  const fixedSet = new Set()
  for (const n of list) {
    const prev = existingPositions && existingPositions[n.nodeId]
    if (prev && isFiniteCoord(prev.x) && isFiniteCoord(prev.y)) {
      const sz = resolveNodeSize(n, depthOf.get(n.nodeId) || n.depth, nodeSizes)
      nextPos[n.nodeId] = { x: Number(prev.x), y: Number(prev.y), width: sz.width, height: sz.height }
      fixedSet.add(n.nodeId)
    }
  }

  const oRect = nextPos[originNodeId] || {
    x: -UPSTREAM_TIER_WIDTHS[0] / 2,
    y: -56,
    width: UPSTREAM_TIER_WIDTHS[0],
    height: 112,
  }
  const pRect = nextPos[parentNodeId] || oRect
  const ocx = oRect.x + oRect.width / 2
  const ocy = oRect.y + oRect.height / 2
  const pcx = pRect.x + pRect.width / 2
  const pcy = pRect.y + pRect.height / 2

  let baseAngle = Math.atan2(pcy - ocy, pcx - ocx)
  if (Math.hypot(pcx - ocx, pcy - ocy) < 12) baseAngle = -152 * DEG

  let leftLimit = -68 * DEG
  let rightLimit = 68 * DEG
  const siblingD1s = (childrenOf.get(originNodeId) || []).filter((id) => id !== parentNodeId && nextPos[id])
  for (const sid of siblingD1s) {
    const sr = nextPos[sid]
    const sa = Math.atan2(sr.y + sr.height / 2 - ocy, sr.x + sr.width / 2 - ocx)
    const diff = normAngle(sa - baseAngle)
    if (diff > 0 && diff * 0.45 < rightLimit) rightLimit = Math.max(18 * DEG, diff * 0.45)
    if (diff < 0 && diff * 0.45 > leftLimit) leftLimit = Math.min(-18 * DEG, diff * 0.45)
  }

  const newSet = new Set(Array.isArray(newNodeIds) ? newNodeIds : [])
  const newList = list.filter((n) => newSet.has(n.nodeId) && !fixedSet.has(n.nodeId))
  if (newList.length === 0) return nextPos

  const lo = baseAngle + leftLimit
  const hi = baseAngle + rightLimit
  const wedgeByNode = new Map()
  const parentWedge = { branchId: parentNodeId, start: lo - 4 * DEG, end: hi + 4 * DEG, mid: baseAngle }

  newList.forEach((n, idx) => {
    const sz = resolveNodeSize(n, depthOf.get(n.nodeId) || n.depth, nodeSizes)
    const rawA = newList.length === 1 ? (lo + hi) / 2 : lo + (hi - lo) * (idx / (newList.length - 1))
    const a = avoidDeadNorth(rawA)
    const stagger = newList.length >= 4 ? (idx % 2 === 0 ? -12 : 42) : 0
    const kcx = pcx + Math.cos(a) * (315 + stagger)
    const kcy = pcy + Math.sin(a) * (210 + stagger * 0.72)
    nextPos[n.nodeId] = {
      x: Math.round(kcx - sz.width / 2),
      y: Math.round(kcy - sz.height / 2),
      width: sz.width,
      height: sz.height,
    }
    wedgeByNode.set(n.nodeId, parentWedge)
  })

  resolveCollisions(nextPos, fixedSet, originNodeId, 48, 44, 75, wedgeByNode)
  return nextPos
}

/**
 * Pure straight taut cords (`M x1 y1 L x2 y2`) connecting single top-center color dot -> top-center color dot,
 * with stepped-back directional arrowheads and non-overlapping capsule label positions.
 */
export function computeStraightEdges(edges = [], positions = {}, depthOf = new Map()) {
  const edgeList = Array.isArray(edges) ? edges.filter(Boolean) : []
  const cardRects = Object.values(positions || {}).filter(Boolean)
  const placedLabels = []

  return edgeList
    .map((edge) => {
      const fromR = positions[edge.fromNodeId]
      const toR = positions[edge.toNodeId]
      if (!fromR || !toR) return null

      const p1 = pinCenterOfRect(fromR)
      const p2 = pinCenterOfRect(toR)
      const dx = p2.x - p1.x
      const dy = p2.y - p1.y
      const len = Math.hypot(dx, dy) || 1
      const ux = dx / len
      const uy = dy / len
      const nx = -uy
      const ny = ux

      const toDepth = depthOf instanceof Map ? (depthOf.get(edge.toNodeId) ?? 1) : 1
      const isTrunk = toDepth === 0
      const d = `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} L ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`

      let arrowPoints = ''
      if (edge.relation === 'prove' || edge.relation === 'conflict') {
        const backDist = Math.min(28, Math.max(15, len * 0.22))
        const tipX = p2.x - ux * backDist
        const tipY = p2.y - uy * backDist
        const aLen = isTrunk ? 8.5 : 7.0
        const aHalfW = isTrunk ? 4.4 : 3.7
        const bx = tipX - ux * aLen
        const by = tipY - uy * aLen
        arrowPoints =
          `${tipX.toFixed(1)},${tipY.toFixed(1)} ` +
          `${(bx + nx * aHalfW).toFixed(1)},${(by + ny * aHalfW).toFixed(1)} ` +
          `${(bx - nx * aHalfW).toFixed(1)},${(by - ny * aHalfW).toFixed(1)}`
      }

      let labelPos = null
      if (edge.label) {
        const estW = Math.max(40, String(edge.label).length * 10.5 + 18)
        const estH = 21
        const candidatesT = [0.5, 0.42, 0.58, 0.34, 0.66, 0.25, 0.75, 0.83, 0.17, 0.88]
        const candidatesN = [0, -14, 14, -26, 26]
        let best = null
        let bestPenalty = Infinity

        for (const t of candidatesT) {
          for (const nOff of candidatesN) {
            const cx = p1.x + dx * t + nx * nOff
            const cy = p1.y + dy * t + ny * nOff
            const box = { x: cx - estW / 2, y: cy - estH / 2, width: estW, height: estH }
            let penalty = Math.abs(t - 0.5) * 16 + Math.abs(nOff) * 0.8
            for (const cr of cardRects) {
              if (rectsOverlap(box, cr, 6)) penalty += 450
            }
            for (const lr of placedLabels) {
              if (rectsOverlap(box, lr, 5)) penalty += 180
            }
            if (penalty < bestPenalty) {
              bestPenalty = penalty
              best = { x: Math.round(cx), y: Math.round(cy), box }
            }
            if (penalty < 1) break
          }
          if (bestPenalty < 1) break
        }
        if (best) {
          placedLabels.push(best.box)
          labelPos = { x: best.x, y: best.y }
        }
      }

      return { edge, p1, p2, d, isTrunk, arrowPoints, labelPos }
    })
    .filter(Boolean)
}

/** Collect all upstream descendants reachable from `rootNodeId` without crossing `originNodeId`. */
export function collectUpstreamSubtree(rootNodeId, edges = [], originNodeId = 'origin') {
  const incoming = new Map()
  for (const e of Array.isArray(edges) ? edges : []) {
    if (!e || !e.fromNodeId || !e.toNodeId) continue
    if (!incoming.has(e.toNodeId)) incoming.set(e.toNodeId, [])
    incoming.get(e.toNodeId).push(e.fromNodeId)
  }
  const visited = new Set([rootNodeId])
  const queue = [rootNodeId]
  while (queue.length > 0) {
    const cur = queue.shift()
    for (const up of incoming.get(cur) || []) {
      if (up === originNodeId || visited.has(up)) continue
      visited.add(up)
      queue.push(up)
    }
  }
  visited.delete(rootNodeId)
  return visited
}

/** Collect the full upstream ancestor chain + downstream path to Origin for a focused card. */
export function collectConnectedChain(focusNodeId, edges = []) {
  const nodeSet = new Set([focusNodeId])
  const edgeSet = new Set()
  const incoming = new Map()
  const outgoing = new Map()
  for (const e of Array.isArray(edges) ? edges : []) {
    if (!e || !e.fromNodeId || !e.toNodeId) continue
    if (!incoming.has(e.toNodeId)) incoming.set(e.toNodeId, [])
    incoming.get(e.toNodeId).push(e)
    if (!outgoing.has(e.fromNodeId)) outgoing.set(e.fromNodeId, [])
    outgoing.get(e.fromNodeId).push(e)
  }

  const qUp = [focusNodeId]
  const seenUp = new Set([focusNodeId])
  while (qUp.length > 0) {
    const cur = qUp.shift()
    for (const e of incoming.get(cur) || []) {
      edgeSet.add(e.edgeId)
      nodeSet.add(e.fromNodeId)
      if (!seenUp.has(e.fromNodeId)) {
        seenUp.add(e.fromNodeId)
        qUp.push(e.fromNodeId)
      }
    }
  }

  const qDown = [focusNodeId]
  const seenDown = new Set([focusNodeId])
  while (qDown.length > 0) {
    const cur = qDown.shift()
    for (const e of outgoing.get(cur) || []) {
      edgeSet.add(e.edgeId)
      nodeSet.add(e.toNodeId)
      if (!seenDown.has(e.toNodeId)) {
        seenDown.add(e.toNodeId)
        qDown.push(e.toNodeId)
      }
    }
  }

  return { nodeSet, edgeSet }
}

/**
 * Resolve visible nodes & edges after applying Red-Line audit filter, collapsed branches,
 * global/per-card known-clue hiding, parent-click Peek Reveal, and synthetic bridge edges.
 */
export function resolveEvidenceWallVisibility(allNodes = [], allEdges = [], options = {}) {
  const auditEnabled = Boolean(options.auditEnabled)
  const knownMode = options.knownMode === 'hide' || options.knownMode === 'show' ? options.knownMode : 'dim'
  const originNodeId = String(options.originNodeId || 'origin')
  const hiddenNodeIds =
    options.hiddenNodeIds instanceof Set
      ? options.hiddenNodeIds
      : new Set(Array.isArray(options.hiddenNodeIds) ? options.hiddenNodeIds : [])
  const unhiddenNodeIds =
    options.unhiddenNodeIds instanceof Set
      ? options.unhiddenNodeIds
      : new Set(Array.isArray(options.unhiddenNodeIds) ? options.unhiddenNodeIds : [])
  const peekHostNodeId = String(options.peekHostNodeId || '')

  const { visibleNodes: baseNodes, visibleEdges: baseEdges } = filterVisibleBoardGraph(allNodes, allEdges, auditEnabled)
  const byId = new Map(baseNodes.map((n) => [n.nodeId, n]))
  const tree = buildUpstreamSpanningTree(baseNodes, baseEdges, originNodeId)

  // 1. Collapsed upstream branches (`collapsedBranch === true`), preserving shared DAG nodes still reachable via uncollapsed paths
  const collapsedRoots = new Set(baseNodes.filter((n) => n && n.collapsedBranch).map((n) => n.nodeId))
  const reachableUncollapsed = new Set()
  if (byId.has(tree.rootId)) {
    const q = [tree.rootId]
    reachableUncollapsed.add(tree.rootId)
    while (q.length > 0) {
      const cur = q.shift()
      if (collapsedRoots.has(cur)) continue
      for (const e of baseEdges) {
        if (e.toNodeId === cur && byId.has(e.fromNodeId) && !reachableUncollapsed.has(e.fromNodeId)) {
          reachableUncollapsed.add(e.fromNodeId)
          q.push(e.fromNodeId)
        }
      }
    }
  }
  const collapsedHidden = new Set()
  const collapsedCounts = new Map()
  for (const n of baseNodes) {
    if (n.collapsedBranch) {
      const sub = collectUpstreamSubtree(n.nodeId, baseEdges, originNodeId)
      let hiddenHere = 0
      for (const id of sub) {
        if (!reachableUncollapsed.has(id)) {
          collapsedHidden.add(id)
          hiddenHere += 1
        }
      }
      if (hiddenHere > 0) collapsedCounts.set(n.nodeId, hiddenHere)
    }
  }

  // 2. Known-clue hiding (conservative global hide + explicit per-card hide)
  const hasUnknownUpstream = (id) => {
    const sub = collectUpstreamSubtree(id, baseEdges, originNodeId)
    for (const sid of sub) {
      const sn = byId.get(sid)
      if (sn && !sn.understood && !collapsedHidden.has(sid)) return true
    }
    return false
  }

  const tuckedKnownSet = new Set()
  if (knownMode !== 'show') {
    for (const n of baseNodes) {
      if (n.nodeId === originNodeId || collapsedHidden.has(n.nodeId) || !n.understood) continue
      if (knownMode === 'hide') {
        if (!unhiddenNodeIds.has(n.nodeId) && !hasUnknownUpstream(n.nodeId)) {
          tuckedKnownSet.add(n.nodeId)
        } else if (hiddenNodeIds.has(n.nodeId)) {
          tuckedKnownSet.add(n.nodeId)
        }
      } else if (knownMode === 'dim') {
        if (hiddenNodeIds.has(n.nodeId)) {
          tuckedKnownSet.add(n.nodeId)
        }
      }
    }
  }

  // Group tucked known clues under their nearest visible downstream host(s)
  // (propagates multi-level hidden known chains like K2 -> K1 -> P cleanly onto P!)
  const tuckedByParent = new Map()
  const outgoingEdges = new Map()
  for (const e of baseEdges) {
    if (!outgoingEdges.has(e.fromNodeId)) outgoingEdges.set(e.fromNodeId, [])
    outgoingEdges.get(e.fromNodeId).push(e.toNodeId)
  }
  for (const tuckedId of tuckedKnownSet) {
    const seen = new Set([tuckedId])
    const q = [tuckedId]
    while (q.length > 0) {
      const cur = q.shift()
      for (const downId of outgoingEdges.get(cur) || []) {
        if (seen.has(downId) || collapsedHidden.has(downId)) continue
        seen.add(downId)
        if (!tuckedKnownSet.has(downId)) {
          if (!tuckedByParent.has(downId)) tuckedByParent.set(downId, new Set())
          tuckedByParent.get(downId).add(tuckedId)
        } else {
          q.push(downId)
        }
      }
    }
  }

  // 3. Peek Reveal: clicking a parent host temporarily reveals its tucked known clues in-place
  const peekedSet = new Set()
  if (peekHostNodeId && tuckedByParent.has(peekHostNodeId)) {
    for (const nid of tuckedByParent.get(peekHostNodeId)) peekedSet.add(nid)
  }

  const effectiveHidden = new Set(collapsedHidden)
  for (const nid of tuckedKnownSet) {
    if (!peekedSet.has(nid)) effectiveHidden.add(nid)
  }

  const visibleNodes = baseNodes.filter((n) => !effectiveHidden.has(n.nodeId))
  const visIds = new Set(visibleNodes.map((n) => n.nodeId))
  const visibleRealEdges = baseEdges.filter((e) => visIds.has(e.fromNodeId) && visIds.has(e.toNodeId))

  // 4. Synthetic dashed bridge edges across 1+ consecutive explicitly hidden intermediate known cards
  const hiddenKnownOnly = new Set()
  for (const nid of tuckedKnownSet) {
    if (!peekedSet.has(nid) && !collapsedHidden.has(nid)) hiddenKnownOnly.add(nid)
  }
  const bridgeEdges = []
  const seenBridgePairs = new Set()
  for (const vNode of visibleNodes) {
    const startId = vNode.nodeId
    const directHidden = (outgoingEdges.get(startId) || []).filter((id) => hiddenKnownOnly.has(id))
    if (directHidden.length === 0) continue
    // Traverse through connected hidden-known component(s) to reach visible downstream target(s)
    const visited = new Set([startId])
    const queue = directHidden.map((hid) => ({ id: hid, firstHidden: hid, hops: 1 }))
    for (const hid of directHidden) visited.add(hid)
    while (queue.length > 0) {
      const { id, firstHidden, hops } = queue.shift()
      for (const downId of outgoingEdges.get(id) || []) {
        if (downId === startId || collapsedHidden.has(downId)) continue
        if (visIds.has(downId)) {
          const pairKey = `${startId}->${downId}`
          if (!seenBridgePairs.has(pairKey)) {
            seenBridgePairs.add(pairKey)
            const firstNode = byId.get(firstHidden)
            bridgeEdges.push({
              edgeId: `bridge_${startId}_${firstHidden}_${downId}`,
              fromNodeId: startId,
              toNodeId: downId,
              relation: 'bridge',
              label: hops > 1 ? `经 ${hops} 个已知` : `经已知: ${firstNode ? firstNode.label : ''}`,
              isBridge: true,
            })
          }
        } else if (hiddenKnownOnly.has(downId) && !visited.has(downId)) {
          visited.add(downId)
          queue.push({ id: downId, firstHidden, hops: hops + 1 })
        }
      }
    }
  }

  return {
    baseNodes,
    baseEdges,
    visibleNodes,
    visibleEdges: visibleRealEdges.concat(bridgeEdges),
    collapsedCounts,
    tuckedByParent,
    tuckedKnownSet,
    peekedSet,
    effectiveHidden,
    depthOf: tree.depthOf,
    parentOf: tree.parentOf,
    childrenOf: tree.childrenOf,
  }
}

/**
 * Legacy deterministic left-to-right layered DAG layout (preserved for classic mode & existing tests).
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

  const columns = new Map()
  for (const n of list) {
    if (!forceAuto && n.posManual && isFiniteCoord(n.posX) && isFiniteCoord(n.posY)) continue
    const d = effectiveDepth.get(n.nodeId) || 0
    const col = Math.max(0, maxDepth - d)
    if (!columns.has(col)) columns.set(col, [])
    columns.get(col).push(n)
  }

  const orderScore = new Map()
  const positions = {}
  const maxColCount = Math.max(1, ...Array.from(columns.values()).map((colNodes) => colNodes.length))
  const totalBlockHeight = maxColCount * cardH + Math.max(0, maxColCount - 1) * rowGap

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

/** Legacy horizontal cubic bezier helper (kept exported for backward compatibility). */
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

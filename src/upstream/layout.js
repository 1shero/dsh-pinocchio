/**
 * Spatial Evidence Wall layout, anti-overlap Bezier curve router & cascading visibility engine.
 *
 * - Default Left -> Right layered column layout (`mode: 'layered'`): Origin anchored at `x = 0`,
 *   outer columns stacked bottom-up in strict DFS order and inner columns anchored to children
 *   barycenters with compact Depth-1 convergence toward Origin's midline (zero curve overlap).
 * - Balanced two-wing layout (`mode: 'wings'`) & disjoint planar-sector radial layout (`mode: 'radial'`).
 * - Incremental outward placement (`placeNewNodesIncrementally`) keeps existing cards rock-steady.
 * - Smooth cubic Bezier curves (`computeBezierEdges`): depart from upstream card facing-side midpoint,
 *   arrive distributed along target card facing edge (sorted by source coordinate, never jammed to 1 point),
 *   using concentric lane-staggered handles so parallel curves never merge or overlap.
 * - Cascading upstream hide (`resolveEvidenceWallVisibility`): hiding any card (single-card or global
 *   `knownMode === 'hide'`) cascades via Origin reachability to hide its exclusive upstream subtree
 *   with zero orphaned cards, plus click-host Peek Reveal restoring the entire hidden branch.
 *
 * Zero module-level mutable state.
 */
import { filterVisibleBoardGraph } from './format.js'

export const UPSTREAM_ORIGIN_WIDTH = 364
export const UPSTREAM_CARD_WIDTH = 290
export const UPSTREAM_CARD_HEIGHT = 108
export const UPSTREAM_COL_GAP = 166
export const UPSTREAM_ROW_GAP = 24
export const UPSTREAM_CANVAS_PAD_X = 56
export const UPSTREAM_CANVAS_PAD_Y = 48

export const UPSTREAM_TIER_WIDTHS = Object.freeze({
  0: UPSTREAM_ORIGIN_WIDTH,
  1: UPSTREAM_CARD_WIDTH,
  2: UPSTREAM_CARD_WIDTH,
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

export function estimateCardSize(node, depth, options = {}) {
  const d = depth !== undefined ? depth : node && node.kind === 'origin' ? 0 : (node && node.depth) || 1
  const tier = tierOfDepth(d)
  const width = UPSTREAM_TIER_WIDTHS[tier] || UPSTREAM_CARD_WIDTH
  if (tier === 0) {
    const hasQuote = Boolean(options && options.hasOriginSelection)
    return { width, height: hasQuote ? 296 : 186 }
  }
  const briefLen = String((node && (node.brief35 || node.summary150)) || '').length
  const briefLines = briefLen > 18 ? 2 : 1
  return { width, height: Math.max(96, 64 + briefLines * 20 + 20) }
}

function resolveNodeSize(node, depth, nodeSizes, sizeOptions) {
  const est = estimateCardSize(node, depth, sizeOptions)
  const measured = nodeSizes && node ? nodeSizes[node.nodeId] : null
  const rawH =
    typeof measured === 'number' ? measured : measured && typeof measured === 'object' ? measured.height : NaN
  if (Number.isFinite(Number(rawH)) && Number(rawH) > 40) {
    return { width: est.width, height: Math.round(Number(rawH)) }
  }
  return est
}

function clampVal(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v))
}

function solveVerticalStack(items, minGap) {
  if (!items.length) return
  for (let i = 1; i < items.length; i += 1) {
    const prev = items[i - 1]
    const cur = items[i]
    const req = prev.cy + prev.h / 2 + (cur.gapBefore ?? minGap) + cur.h / 2
    if (cur.cy < req) cur.cy = req
  }
  for (let i = items.length - 2; i >= 0; i -= 1) {
    const cur = items[i]
    const next = items[i + 1]
    const maxCy = next.cy - next.h / 2 - (next.gapBefore ?? minGap) - cur.h / 2
    if (cur.cy > maxCy) cur.cy = maxCy
  }
  for (let i = 1; i < items.length; i += 1) {
    const prev = items[i - 1]
    const cur = items[i]
    const req = prev.cy + prev.h / 2 + (cur.gapBefore ?? minGap) + cur.h / 2
    if (cur.cy < req) cur.cy = req
  }
}

function layoutColumnWing(rootIds, dir, visSet, childrenOf, parentOf, sizeOf, oSz, positions) {
  const colGap0 = dir < 0 ? 226 : 206
  const colGapOuter = 166
  const rowGap = 24
  const outerRowGap = 20
  const groupGap = 36

  const cols = new Map()
  let maxD = 0
  const walk = (id, d) => {
    if (!visSet.has(id)) return
    maxD = Math.max(maxD, d)
    if (!cols.has(d)) cols.set(d, [])
    cols.get(d).push(id)
    const kids = (childrenOf.get(id) || []).filter((k) => visSet.has(k))
    for (const k of kids) walk(k, d + 1)
  }
  for (const rid of rootIds) walk(rid, 1)
  if (maxD === 0) return

  const colX = (d) => {
    if (dir < 0) {
      return d === 1
        ? -(UPSTREAM_CARD_WIDTH + colGap0)
        : -(UPSTREAM_CARD_WIDTH + colGap0) - (d - 1) * (UPSTREAM_CARD_WIDTH + colGapOuter)
    }
    return d === 1 ? oSz.width + colGap0 : oSz.width + colGap0 + (d - 1) * (UPSTREAM_CARD_WIDTH + colGapOuter)
  }

  const centerY = new Map()
  for (let d = maxD; d >= 1; d -= 1) {
    const ids = cols.get(d) || []
    if (!ids.length) continue
    const gapBase = d === 1 ? rowGap : outerRowGap

    if (d === maxD) {
      let cur = 0
      const items = ids.map((id, idx) => {
        const h = (sizeOf.get(id) || { height: UPSTREAM_CARD_HEIGHT }).height
        const prevParent = idx > 0 ? parentOf.get(ids[idx - 1]) : null
        const curParent = parentOf.get(id)
        const gap = idx === 0 ? 0 : prevParent !== curParent ? groupGap : gapBase
        cur += gap
        const cy = cur + h / 2
        cur += h
        return { id, h, cy }
      })
      const mid = cur / 2
      for (const it of items) centerY.set(it.id, it.cy - mid)
    } else {
      const items = ids.map((id, idx) => {
        const h = (sizeOf.get(id) || { height: UPSTREAM_CARD_HEIGHT }).height
        const kids = (childrenOf.get(id) || []).filter((k) => visSet.has(k) && centerY.has(k))
        let target = null
        if (kids.length) {
          const firstCy = centerY.get(kids[0])
          const lastCy = centerY.get(kids[kids.length - 1])
          const avg = (firstCy + lastCy) / 2
          target = d === 1 ? avg * 0.74 : avg
        }
        const prevParent = idx > 0 ? parentOf.get(ids[idx - 1]) : null
        const curParent = parentOf.get(id)
        const gapBefore = idx === 0 ? 0 : prevParent !== curParent ? groupGap : gapBase
        return { id, h, target, cy: 0, gapBefore }
      })

      const anchored = items.map((it, idx) => (it.target !== null ? idx : -1)).filter((i) => i >= 0)
      if (!anchored.length) {
        let cur = 0
        for (const it of items) {
          cur += it.gapBefore
          it.cy = cur + it.h / 2
          cur += it.h
        }
        const mid = cur / 2
        for (const it of items) it.cy -= mid
      } else {
        for (const i of anchored) items[i].cy = items[i].target
        for (let i = anchored[0] - 1; i >= 0; i -= 1) {
          const nxt = items[i + 1]
          items[i].cy = nxt.cy - nxt.h / 2 - (nxt.gapBefore || gapBase) - items[i].h / 2
        }
        for (let i = anchored[anchored.length - 1] + 1; i < items.length; i += 1) {
          const prv = items[i - 1]
          items[i].cy = prv.cy + prv.h / 2 + (items[i].gapBefore || gapBase) + items[i].h / 2
        }
        for (let a = 0; a < anchored.length - 1; a += 1) {
          const lo = anchored[a]
          const hi = anchored[a + 1]
          const span = hi - lo
          for (let i = lo + 1; i < hi; i += 1) {
            const frac = (i - lo) / span
            items[i].cy = items[lo].cy + (items[hi].cy - items[lo].cy) * frac
          }
        }
        solveVerticalStack(items, gapBase)
        if (d === 1) {
          const top = items[0].cy - items[0].h / 2
          const bot = items[items.length - 1].cy + items[items.length - 1].h / 2
          const mid = (top + bot) / 2
          for (const it of items) it.cy -= mid
        }
      }
      for (const it of items) centerY.set(it.id, it.cy)
    }
  }

  for (let d = 1; d <= maxD; d += 1) {
    const x = colX(d)
    for (const id of cols.get(d) || []) {
      const sz = sizeOf.get(id) || { width: UPSTREAM_CARD_WIDTH, height: UPSTREAM_CARD_HEIGHT }
      const cy = centerY.get(id) || 0
      positions[id] = { x: Math.round(x), y: Math.round(cy - sz.height / 2), width: sz.width, height: sz.height }
    }
  }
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
 * Compute spatial Evidence Wall coordinates (`mode: 'layered' | 'wings' | 'radial'`).
 * Default is `'layered'` (single-side Left -> Right anti-overlap column flow).
 * When `forceAuto` is false, preserves nodes that already have finite persisted coordinates
 * and only places unpositioned nodes incrementally.
 */
export function computeBoardLayout(nodes = [], edges = [], options = {}) {
  const list = Array.isArray(nodes) ? nodes.filter(Boolean) : []
  const edgeList = Array.isArray(edges) ? edges.filter(Boolean) : []
  const originNodeId = String(options.originNodeId || 'origin')
  const mode = options.mode === 'wings' || options.mode === 'radial' ? options.mode : 'layered'
  const forceAuto = Boolean(options.forceAuto)
  const nodeSizes = options.nodeSizes && typeof options.nodeSizes === 'object' ? options.nodeSizes : null
  const sizeOptions = { hasOriginSelection: Boolean(options.hasOriginSelection) }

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
  // honor existing coordinates across ALL modes and only place missing nodes incrementally!
  if (!forceAuto) {
    const existing = {}
    const missing = []
    for (const n of list) {
      const d = depthOf.get(n.nodeId) || 0
      const sz = resolveNodeSize(n, d, nodeSizes, sizeOptions)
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
            mode,
            nodeSizes,
            hasOriginSelection: sizeOptions.hasOriginSelection,
          })
        }
      }
      return finalizeBoardBounds(positions, depthOf, parentOf, childrenOf, maxDepth)
    }
  }

  const sizeOf = new Map(
    list.map((n) => [n.nodeId, resolveNodeSize(n, depthOf.get(n.nodeId) || 0, nodeSizes, sizeOptions)]),
  )
  const visSet = new Set(list.map((n) => n.nodeId))
  const oSz = sizeOf.get(rootId) || resolveNodeSize(byId.get(rootId), 0, nodeSizes, sizeOptions)
  const d1 = childrenOf.get(rootId) || []

  if (mode === 'layered') {
    const positions = {}
    positions[rootId] = { x: 0, y: Math.round(-oSz.height / 2), width: oSz.width, height: oSz.height }
    layoutColumnWing(d1, -1, visSet, childrenOf, parentOf, sizeOf, oSz, positions)
    return finalizeBoardBounds(positions, depthOf, parentOf, childrenOf, maxDepth)
  }

  // Full weighted layout (`wings` or `radial`)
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
  if (mode === 'wings') {
    positions[rootId] = { x: 0, y: Math.round(-oSz.height / 2), width: oSz.width, height: oSz.height }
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
    layoutColumnWing(leftWing, -1, visSet, childrenOf, parentOf, sizeOf, oSz, positions)
    layoutColumnWing(rightWing, 1, visSet, childrenOf, parentOf, sizeOf, oSz, positions)
    return finalizeBoardBounds(positions, depthOf, parentOf, childrenOf, maxDepth)
  }

  positions[rootId] = {
    x: Math.round(-oSz.width / 2),
    y: Math.round(-oSz.height / 2),
    width: oSz.width,
    height: oSz.height,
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
 * Incrementally place newly added nodes outward from `parentNodeId` while keeping every
 * already-positioned card strictly fixed.
 * In default `layered` (or `wings`) mode, stacks new nodes cleanly in the next column outward;
 * in `radial` mode, places them inside a safe disjoint angular wedge.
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
  const mode = options.mode === 'radial' || options.mode === 'wings' ? options.mode : 'layered'
  const nodeSizes = options.nodeSizes && typeof options.nodeSizes === 'object' ? options.nodeSizes : null
  const sizeOptions = { hasOriginSelection: Boolean(options.hasOriginSelection) }
  const { depthOf, childrenOf } = buildUpstreamSpanningTree(list, edgeList, originNodeId)

  const nextPos = {}
  const fixedSet = new Set()
  for (const n of list) {
    const prev = existingPositions && existingPositions[n.nodeId]
    if (prev && isFiniteCoord(prev.x) && isFiniteCoord(prev.y)) {
      const sz = resolveNodeSize(n, depthOf.get(n.nodeId) || n.depth, nodeSizes, sizeOptions)
      nextPos[n.nodeId] = { x: Number(prev.x), y: Number(prev.y), width: sz.width, height: sz.height }
      fixedSet.add(n.nodeId)
    }
  }

  const oRect = nextPos[originNodeId] || {
    x: 0,
    y: -140,
    width: UPSTREAM_ORIGIN_WIDTH,
    height: 280,
  }
  const pRect = nextPos[parentNodeId] || oRect
  const ocx = oRect.x + oRect.width / 2
  const ocy = oRect.y + oRect.height / 2
  const pcx = pRect.x + pRect.width / 2
  const pcy = pRect.y + pRect.height / 2

  const newSet = new Set(Array.isArray(newNodeIds) ? newNodeIds : [])
  const newList = list.filter((n) => newSet.has(n.nodeId) && !fixedSet.has(n.nodeId))
  if (newList.length === 0) return nextPos

  if (mode === 'layered' || mode === 'wings') {
    const dir = mode === 'wings' && pcx > ocx + 12 ? 1 : -1
    const colGap = parentNodeId === originNodeId ? 226 : 166
    const rowGap = 22
    const sizes = newList.map((n) => resolveNodeSize(n, depthOf.get(n.nodeId) || n.depth, nodeSizes, sizeOptions))
    const totalH = sizes.reduce((sum, sz, idx) => sum + sz.height + (idx > 0 ? rowGap : 0), 0)
    let curY = pcy - totalH / 2
    newList.forEach((n, idx) => {
      const sz = sizes[idx]
      const x = dir < 0 ? pRect.x - colGap - sz.width : pRect.x + pRect.width + colGap
      nextPos[n.nodeId] = { x: Math.round(x), y: Math.round(curY), width: sz.width, height: sz.height }
      curY += sz.height + rowGap
    })
    resolveCollisions(nextPos, fixedSet, originNodeId, 34, 22, 60)
    return nextPos
  }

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

  const lo = baseAngle + leftLimit
  const hi = baseAngle + rightLimit
  const wedgeByNode = new Map()
  const parentWedge = { branchId: parentNodeId, start: lo - 4 * DEG, end: hi + 4 * DEG, mid: baseAngle }

  newList.forEach((n, idx) => {
    const sz = resolveNodeSize(n, depthOf.get(n.nodeId) || n.depth, nodeSizes, sizeOptions)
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

export function cubicPoint(p0, c1, c2, p3, t) {
  const u = 1 - t
  return {
    x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p3.x,
    y: u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p3.y,
  }
}

export function cubicTangent(p0, c1, c2, p3, t) {
  const u = 1 - t
  return {
    x: 3 * u * u * (c1.x - p0.x) + 6 * u * t * (c2.x - c1.x) + 3 * t * t * (p3.x - c2.x),
    y: 3 * u * u * (c1.y - p0.y) + 6 * u * t * (c2.y - c1.y) + 3 * t * t * (p3.y - c2.y),
  }
}

function pickFacingSides(fromRect, toRect) {
  const fcx = fromRect.x + fromRect.width / 2
  const fcy = fromRect.y + fromRect.height / 2
  const tcx = toRect.x + toRect.width / 2
  const tcy = toRect.y + toRect.height / 2
  const dx = tcx - fcx
  const dy = tcy - fcy
  if (Math.abs(dx) * 1.25 >= Math.abs(dy)) {
    return dx >= 0 ? { fromSide: 'right', toSide: 'left' } : { fromSide: 'left', toSide: 'right' }
  }
  return dy >= 0 ? { fromSide: 'bottom', toSide: 'top' } : { fromSide: 'top', toSide: 'bottom' }
}

function pointOnSide(rect, side, frac = 0.5) {
  if (side === 'left') return { x: rect.x, y: rect.y + rect.height * frac, nx: -1, ny: 0 }
  if (side === 'right') return { x: rect.x + rect.width, y: rect.y + rect.height * frac, nx: 1, ny: 0 }
  if (side === 'top') return { x: rect.x + rect.width * frac, y: rect.y, nx: 0, ny: -1 }
  return { x: rect.x + rect.width * frac, y: rect.y + rect.height, nx: 0, ny: 1 }
}

/**
 * Smooth non-overlapping cubic Bezier router:
 * - Exits from upstream card facing-side midpoint (`frac = 0.5`)
 * - Arrives distributed along target card facing edge (`[0.16 .. 0.84]`, sorted by source coordinate)
 * - Concentric staggered Bezier inflection lanes prevent parallel curves from merging or overlapping
 * - Directional arrowheads aligned to final Bezier tangent + overlap-free capsule label positions
 */
export function computeBezierEdges(edges = [], positions = {}, depthOf = new Map()) {
  const edgeList = Array.isArray(edges) ? edges.filter(Boolean) : []
  const cardRects = Object.values(positions || {}).filter(Boolean)
  const sideChoice = new Map()
  const incomingBuckets = new Map()

  for (const e of edgeList) {
    const fr = positions[e.fromNodeId]
    const tr = positions[e.toNodeId]
    if (!fr || !tr) continue
    const sides = pickFacingSides(fr, tr)
    sideChoice.set(e.edgeId, sides)
    const key = `${e.toNodeId}:${sides.toSide}`
    if (!incomingBuckets.has(key)) incomingBuckets.set(key, [])
    incomingBuckets.get(key).push({
      edge: e,
      sortVal: sides.toSide === 'left' || sides.toSide === 'right' ? fr.y + fr.height / 2 : fr.x + fr.width / 2,
    })
  }

  const arrivalFrac = new Map()
  const laneSpec = new Map()
  for (const bucket of incomingBuckets.values()) {
    bucket.sort((a, b) => a.sortVal - b.sortVal)
    const n = bucket.length
    const pad = n >= 4 ? 0.16 : 0.22
    const upper = []
    const lower = []
    bucket.forEach((item, idx) => {
      const frac = n === 1 ? 0.5 : pad + ((1 - pad * 2) * idx) / (n - 1)
      arrivalFrac.set(item.edge.edgeId, frac)
      const fr = positions[item.edge.fromNodeId]
      const tr = positions[item.edge.toNodeId]
      const sides = sideChoice.get(item.edge.edgeId)
      const isHoriz = sides.toSide === 'left' || sides.toSide === 'right'
      const p1Main = isHoriz ? fr.y + fr.height / 2 : fr.x + fr.width / 2
      const p2Main = isHoriz ? tr.y + tr.height * frac : tr.x + tr.width * frac
      const delta = p1Main - p2Main
      if (Math.abs(delta) < 18) {
        laneSpec.set(item.edge.edgeId, { alpha: 0.45, beta: 0.45 })
      } else if (delta < 0) {
        upper.push({ id: item.edge.edgeId, dist: Math.abs(delta) })
      } else {
        lower.push({ id: item.edge.edgeId, dist: Math.abs(delta) })
      }
    })
    const assignHalfLanes = (half) => {
      half.sort((a, b) => a.dist - b.dist)
      const k = half.length
      half.forEach((item, rank) => {
        if (k === 1) {
          laneSpec.set(item.id, { alpha: 0.46, beta: 0.46 })
        } else {
          const u = rank / (k - 1)
          laneSpec.set(item.id, {
            alpha: 0.3 + u * 0.4,
            beta: 0.6 - u * 0.36,
          })
        }
      })
    }
    assignHalfLanes(upper)
    assignHalfLanes(lower)
  }

  const routed = []
  const placedLabels = []

  for (const edge of edgeList) {
    const fr = positions[edge.fromNodeId]
    const tr = positions[edge.toNodeId]
    const sides = sideChoice.get(edge.edgeId)
    if (!fr || !tr || !sides) continue

    const p1 = pointOnSide(fr, sides.fromSide, 0.5)
    const p2Raw = pointOnSide(tr, sides.toSide, arrivalFrac.get(edge.edgeId) ?? 0.5)
    const p2 = { x: p2Raw.x + p2Raw.nx * 3, y: p2Raw.y + p2Raw.ny * 3, nx: p2Raw.nx, ny: p2Raw.ny }

    const isHoriz = sides.fromSide === 'left' || sides.fromSide === 'right'
    const primaryGap = isHoriz ? Math.abs(p2.x - p1.x) : Math.abs(p2.y - p1.y)
    const spec = laneSpec.get(edge.edgeId) || { alpha: 0.45, beta: 0.45 }
    const effGap =
      primaryGap >= 36 ? Math.min(primaryGap, 340) : Math.max(44, Math.hypot(p2.x - p1.x, p2.y - p1.y) * 0.36)
    const h1 = clampVal(effGap * spec.alpha, 28, Math.max(36, primaryGap * 0.78))
    const h2 = clampVal(effGap * spec.beta, 24, Math.max(36, primaryGap * 0.78))
    const c1 = { x: p1.x + p1.nx * h1, y: p1.y + p1.ny * h1 }
    const c2 = { x: p2.x + p2.nx * h2, y: p2.y + p2.ny * h2 }

    const tan = cubicTangent(p1, c1, c2, p2, 0.99)
    const tLen = Math.hypot(tan.x, tan.y) || 1
    const ux = tan.x / tLen
    const uy = tan.y / tLen
    const px = -uy
    const py = ux
    const aLen = 10
    const aHalf = 4.6
    const tipX = p2Raw.x + p2Raw.nx * 1
    const tipY = p2Raw.y + p2Raw.ny * 1
    const baseX = tipX - ux * aLen
    const baseY = tipY - uy * aLen
    const arrowPoints =
      `${tipX.toFixed(1)},${tipY.toFixed(1)} ` +
      `${(baseX + px * aHalf).toFixed(1)},${(baseY + py * aHalf).toFixed(1)} ` +
      `${(baseX - px * aHalf).toFixed(1)},${(baseY - py * aHalf).toFixed(1)}`

    const endStrokeX = tipX - ux * 6
    const endStrokeY = tipY - uy * 6
    const d = `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${c1.x.toFixed(1)} ${c1.y.toFixed(1)}, ${c2.x.toFixed(1)} ${c2.y.toFixed(1)}, ${endStrokeX.toFixed(1)} ${endStrokeY.toFixed(1)}`

    const toDepth = depthOf instanceof Map ? (depthOf.get(edge.toNodeId) ?? 1) : 1
    const isTrunk = toDepth === 0

    let labelPos = null
    if (edge.label) {
      const lw = Math.max(56, String(edge.label).length * 12 + 24)
      const lh = 26
      const candidates = [0.48, 0.56, 0.4, 0.64, 0.32, 0.7, 0.26]
      let best = null
      let bestPenalty = Infinity
      for (const t of candidates) {
        const pt = cubicPoint(p1, c1, c2, p2, t)
        const box = { x: pt.x - lw / 2, y: pt.y - lh / 2, width: lw, height: lh }
        let penalty = Math.abs(t - 0.48) * 18
        for (const cr of cardRects) {
          if (rectsOverlap(box, cr, 5)) penalty += 400
        }
        for (const lr of placedLabels) {
          if (rectsOverlap(box, lr, 7)) penalty += 180
        }
        if (penalty < bestPenalty) {
          bestPenalty = penalty
          best = { x: Math.round(pt.x), y: Math.round(pt.y), box }
        }
        if (penalty < 1) break
      }
      if (best) {
        placedLabels.push(best.box)
        labelPos = { x: best.x, y: best.y }
      }
    }

    routed.push({ edge, p1, c1, c2, p2, d, isTrunk, arrowPoints, labelPos })
  }
  return routed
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

  // 2. Cascading card hiding: hiding any card (explicit single-card OR global knownMode='hide')
  //    cascades via Origin reachability to hide its exclusive upstream subtree — ZERO orphan cards!
  const tuckedRootSet = new Set()
  if (knownMode !== 'show') {
    for (const n of baseNodes) {
      if (n.nodeId === originNodeId || collapsedHidden.has(n.nodeId)) continue
      if (hiddenNodeIds.has(n.nodeId)) {
        tuckedRootSet.add(n.nodeId)
      } else if (knownMode === 'hide' && n.understood && !unhiddenNodeIds.has(n.nodeId)) {
        tuckedRootSet.add(n.nodeId)
      }
    }
  }

  const reachableFromOrigin = new Set()
  if (byId.has(tree.rootId)) {
    reachableFromOrigin.add(tree.rootId)
    const rq = [tree.rootId]
    while (rq.length > 0) {
      const cur = rq.shift()
      for (const e of baseEdges) {
        if (e.toNodeId !== cur) continue
        const up = e.fromNodeId
        if (!byId.has(up) || reachableFromOrigin.has(up) || collapsedHidden.has(up) || tuckedRootSet.has(up)) continue
        reachableFromOrigin.add(up)
        rq.push(up)
      }
    }
  }

  const tuckedKnownSet = new Set(tuckedRootSet)
  for (const n of baseNodes) {
    if (n.nodeId === originNodeId || collapsedHidden.has(n.nodeId)) continue
    if (!reachableFromOrigin.has(n.nodeId)) tuckedKnownSet.add(n.nodeId)
  }

  // Group directly-tucked root children under their visible downstream host(s) & count full hidden subtrees
  const tuckedByParent = new Map()
  const tuckedTotalByParent = new Map()
  for (const e of baseEdges) {
    if (tuckedRootSet.has(e.fromNodeId) && reachableFromOrigin.has(e.toNodeId)) {
      if (!tuckedByParent.has(e.toNodeId)) tuckedByParent.set(e.toNodeId, new Set())
      tuckedByParent.get(e.toNodeId).add(e.fromNodeId)
    }
  }
  for (const [hostId, roots] of tuckedByParent.entries()) {
    const cluster = new Set()
    for (const rId of roots) {
      cluster.add(rId)
      for (const sid of collectUpstreamSubtree(rId, baseEdges, originNodeId)) {
        if (!collapsedHidden.has(sid) && !reachableFromOrigin.has(sid)) cluster.add(sid)
      }
    }
    tuckedTotalByParent.set(hostId, cluster.size)
  }

  // 3. Peek Reveal: clicking a parent host temporarily reveals its tucked roots AND their cascaded upstream subtrees
  const peekedSet = new Set()
  if (peekHostNodeId && tuckedByParent.has(peekHostNodeId)) {
    for (const rId of tuckedByParent.get(peekHostNodeId)) {
      peekedSet.add(rId)
      for (const sid of collectUpstreamSubtree(rId, baseEdges, originNodeId)) {
        if (!collapsedHidden.has(sid) && !reachableFromOrigin.has(sid)) peekedSet.add(sid)
      }
    }
  }

  const effectiveHidden = new Set(collapsedHidden)
  for (const nid of tuckedKnownSet) {
    if (!peekedSet.has(nid)) effectiveHidden.add(nid)
  }

  const visibleNodes = baseNodes.filter((n) => !effectiveHidden.has(n.nodeId))
  const visIds = new Set(visibleNodes.map((n) => n.nodeId))
  const visibleEdges = baseEdges.filter((e) => visIds.has(e.fromNodeId) && visIds.has(e.toNodeId))

  return {
    baseNodes,
    baseEdges,
    visibleNodes,
    visibleEdges,
    collapsedCounts,
    tuckedByParent,
    tuckedTotalByParent,
    tuckedRootSet,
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

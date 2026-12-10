/**
 * Pure camera choreography, 2-stage semantic zoom (LOD) & client board preferences
 * for Mainline B1 Upstream Evidence Board (`src/upstream/camera.js`).
 *
 * - World-space center interpolation helpers (straight world-line glide, zero curved drift)
 * - World-locked rigid wall dot-grid math with smooth octave doubling
 * - 2-stage LOD hysteresis (`<= 0.68` overview <-> `>= 0.74` detail) + inverse-compensated title scale
 * - Click-card choreography: non-leaf frames cluster, leaf reuses parent cluster, viewport deadband,
 *   `[0.76, 1.02]` comfort zoom floor, progressive nearest-first outlier drop
 * - Click-edge rail-guided hop endpoint resolver (constant-zoom straight rail)
 * - Safe per-board `localStorage` prefs (`dsh.upstream.prefs.v1.<boardId>`)
 *
 * Zero module-level mutable state.
 */
import { pinCenterOfRect } from './layout.js'

export const CAMERA_MIN_ZOOM = 0.28
export const CAMERA_MAX_ZOOM = 2.0
export const LOD_ENTER_ZOOM = 0.68
export const LOD_EXIT_ZOOM = 0.74
export const MIN_COMFORT_ZOOM = 0.76
export const MAX_COMFORT_ZOOM = 1.02
export const UPSTREAM_PREFS_PREFIX = 'dsh.upstream.prefs.v1.'

function clampZoom(z, min = CAMERA_MIN_ZOOM, max = CAMERA_MAX_ZOOM) {
  const n = Number(z)
  if (!Number.isFinite(n)) return 1
  return Math.round(Math.max(min, Math.min(max, n)) * 1000) / 1000
}

export function computeBoundsOfNodes(positions = {}, ids = null) {
  const list = (Array.isArray(ids) ? ids.map((id) => positions[id]) : Object.values(positions || {})).filter(Boolean)
  if (list.length === 0) {
    return { minX: -200, minY: -120, maxX: 200, maxY: 120, width: 400, height: 240, cx: 0, cy: 0 }
  }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const r of list) {
    if (r.x < minX) minX = r.x
    if (r.y < minY) minY = r.y
    if (r.x + r.width > maxX) maxX = r.x + r.width
    if (r.y + r.height > maxY) maxY = r.y + r.height
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
    cx: (minX + maxX) / 2,
    cy: (minY + maxY) / 2,
  }
}

export function camToWorldCenter(cam, vpW, vpH) {
  const z = clampZoom(cam && cam.zoom ? cam.zoom : 1)
  const w = Math.max(1, Number(vpW) || 800)
  const h = Math.max(1, Number(vpH) || 500)
  return {
    wx: (w / 2 - (Number(cam && cam.x) || 0)) / z,
    wy: (h / 2 - (Number(cam && cam.y) || 0)) / z,
    zoom: z,
  }
}

export function worldCenterToCam(wc, vpW, vpH) {
  const z = clampZoom(wc && wc.zoom ? wc.zoom : 1)
  const w = Math.max(1, Number(vpW) || 800)
  const h = Math.max(1, Number(vpH) || 500)
  return {
    x: w / 2 - (Number(wc && wc.wx) || 0) * z,
    y: h / 2 - (Number(wc && wc.wy) || 0) * z,
    zoom: z,
  }
}

export function computeFitWorldTarget(bounds, vpW, vpH, options = {}) {
  const w = Math.max(240, Number(vpW) || 800)
  const h = Math.max(200, Number(vpH) || 500)
  const padX = Number.isFinite(Number(options.padX)) ? Number(options.padX) : 54
  const padY = Number.isFinite(Number(options.padY)) ? Number(options.padY) : 54
  const minZ = Number.isFinite(Number(options.minZoom)) ? Number(options.minZoom) : 0.3
  const maxZ = Number.isFinite(Number(options.maxZoom)) ? Number(options.maxZoom) : MAX_COMFORT_ZOOM
  const defaultBottom = options.minimapCollapsed ? 44 : 68
  const bottomOffset = Number.isFinite(Number(options.bottomOffset)) ? Number(options.bottomOffset) : defaultBottom

  const usableW = Math.max(180, w - padX * 2)
  const usableH = Math.max(140, h - padY * 2 - bottomOffset)
  const zx = usableW / Math.max(1, Number(bounds && bounds.width) || 400)
  const zy = usableH / Math.max(1, Number(bounds && bounds.height) || 240)
  const zoom = clampZoom(Math.min(zx, zy), minZ, maxZ)
  const wy = (Number(bounds && bounds.cy) || 0) + bottomOffset / 2 / zoom
  return { wx: Number(bounds && bounds.cx) || 0, wy, zoom }
}

export function computeZoomAroundPoint(cam, nextZoom, localX, localY) {
  const curZ = clampZoom(cam && cam.zoom ? cam.zoom : 1)
  const curX = Number(cam && cam.x) || 0
  const curY = Number(cam && cam.y) || 0
  const clamped = clampZoom(nextZoom)
  const wx = (localX - curX) / curZ
  const wy = (localY - curY) / curZ
  return {
    x: localX - wx * clamped,
    y: localY - wy * clamped,
    zoom: clamped,
  }
}

/** World-locked rigid wall dot-grid step & offset (doubles octave smoothly at low zoom). */
export function computeWorldGridMetrics(cam, baseWorldGrid = 24) {
  const z = clampZoom(cam && cam.zoom ? cam.zoom : 1)
  const x = Number(cam && cam.x) || 0
  const y = Number(cam && cam.y) || 0
  let worldGrid = Math.max(12, Number(baseWorldGrid) || 24)
  while (worldGrid * z < 14) worldGrid *= 2
  const screenStep = worldGrid * z
  const bgX = ((x % screenStep) + screenStep) % screenStep
  const bgY = ((y % screenStep) + screenStep) % screenStep
  return { worldGrid, screenStep, bgX, bgY }
}

/** 2-stage LOD hysteresis: enter overview at <= 0.68, exit back to detail at >= 0.74. */
export function resolveLodMode(prevMode, zoom) {
  const z = Number(zoom) || 1
  const prev = prevMode === 'overview' ? 'overview' : 'detail'
  if (prev === 'detail' && z <= LOD_ENTER_ZOOM) return 'overview'
  if (prev === 'overview' && z >= LOD_EXIT_ZOOM) return 'detail'
  return prev
}

/** Inverse-compensated world font/marker sizes so LOD overview titles stay crisp at any zoom. */
export function computeLodMetrics(zoom) {
  const safeZ = Math.max(0.32, Number(zoom) || 1)
  return {
    fsOrigin: Math.round(Math.min(22.5, Math.max(15, 14.0 / safeZ)) * 10) / 10,
    fsL1: Math.round(Math.min(20.5, Math.max(14, 12.8 / safeZ)) * 10) / 10,
    fsL2: Math.round(Math.min(18.5, Math.max(12.5, 11.5 / safeZ)) * 10) / 10,
    dotScale: Math.round(Math.min(1.4, Math.max(1.0, 0.78 / safeZ)) * 100) / 100,
    pillScale: Math.round(Math.min(1.22, Math.max(1.0, 0.65 / safeZ)) * 100) / 100,
  }
}

/** Soft pan clamp keeping at least `margin` px of the content box reachable inside the viewport. */
export function clampCameraPan(cam, contentBounds, vpW, vpH, margin = 120) {
  if (!contentBounds) return cam
  const z = clampZoom(cam && cam.zoom ? cam.zoom : 1)
  const w = Math.max(200, Number(vpW) || 800)
  const h = Math.max(160, Number(vpH) || 500)
  const minX = margin - contentBounds.maxX * z
  const maxX = w - margin - contentBounds.minX * z
  const minY = margin - contentBounds.maxY * z
  const maxY = h - margin - contentBounds.minY * z
  const x = minX <= maxX ? Math.max(minX, Math.min(maxX, cam.x)) : (minX + maxX) / 2
  const y = minY <= maxY ? Math.max(minY, Math.min(maxY, cam.y)) : (minY + maxY) / 2
  return { x, y, zoom: z }
}

/**
 * Click-card & cord-hop camera planner:
 * - Non-leaf: frames clicked card + direct outward visible children (including peeked known clues)
 * - Outer leaf: reuses its direct parent's framing cluster (stable view while browsing leaves)
 * - Comfort zoom floor `[0.76, 1.02]` (never trips `<= 0.68` LOD collapse)
 * - Viewport deadband: returns `null` when cluster is already comfortably in view
 * - Progressive nearest-first outlier drop: drops overly far children instead of shrinking below 0.76x
 */
export function computeCardFocusPlan(clickedId, ctx = {}) {
  const positions = ctx.positions || {}
  const visibleEdges = Array.isArray(ctx.visibleEdges) ? ctx.visibleEdges : []
  const visSet =
    ctx.visibleNodeIds instanceof Set
      ? ctx.visibleNodeIds
      : new Set(Array.isArray(ctx.visibleNodeIds) ? ctx.visibleNodeIds : Object.keys(positions))
  const parentOf = ctx.parentOf instanceof Map ? ctx.parentOf : new Map()
  const originNodeId = String(ctx.originNodeId || 'origin')
  const camera = ctx.camera || { x: 0, y: 0, zoom: 1 }
  const vpW = Math.max(260, Number(ctx.viewportWidth) || 800)
  const vpH = Math.max(200, Number(ctx.viewportHeight) || 500)
  const minimapCollapsed = Boolean(ctx.minimapCollapsed)
  const forceEnsureTarget = Boolean(ctx.forceEnsureTarget)
  const centerTargetDirectly = Boolean(ctx.centerTargetDirectly)
  const railMode = Boolean(ctx.railMode)

  const cRect = positions[clickedId]
  if (!cRect) return null

  const visibleDirectChildren = (nid) =>
    visibleEdges
      .filter((e) => e && e.toNodeId === nid && visSet.has(e.fromNodeId) && positions[e.fromNodeId])
      .map((e) => e.fromNodeId)

  const clickedKids = visibleDirectChildren(clickedId)
  let anchorId = clickedId
  let clusterIds = [clickedId, ...clickedKids]

  // Outer leaf reuses its direct parent's framing cluster so browsing leaves never whips the viewport
  if (clickedKids.length === 0 && clickedId !== originNodeId && !centerTargetDirectly) {
    const parentId = parentOf.get(clickedId)
    if (parentId && visSet.has(parentId) && positions[parentId]) {
      anchorId = parentId
      clusterIds = [parentId, ...visibleDirectChildren(parentId)]
    }
  }

  const safePadX = 36
  const safeTop = 44
  const safeBottom = minimapCollapsed ? 58 : 116
  const isRectInside = (r, cam) => {
    const l = cam.x + r.x * cam.zoom
    const ri = cam.x + (r.x + r.width) * cam.zoom
    const t = cam.y + r.y * cam.zoom
    const b = cam.y + (r.y + r.height) * cam.zoom
    return l >= safePadX && ri <= vpW - safePadX && t >= safeTop && b <= vpH - safeBottom
  }

  const aRect = positions[anchorId] || cRect
  const acx = aRect.x + aRect.width / 2
  const acy = aRect.y + aRect.height / 2
  const uniqueCluster = Array.from(new Set(clusterIds)).filter((id) => Boolean(positions[id]))
  const sortedCandidates = uniqueCluster.slice().sort((idA, idB) => {
    if (forceEnsureTarget) {
      if (idA === clickedId) return -1
      if (idB === clickedId) return 1
    }
    if (idA === anchorId) return -1
    if (idB === anchorId) return 1
    const rA = positions[idA]
    const rB = positions[idB]
    const dA = Math.hypot(rA.x + rA.width / 2 - acx, rA.y + rA.height / 2 - acy)
    const dB = Math.hypot(rB.x + rB.width / 2 - acx, rB.y + rB.height / 2 - acy)
    return dA - dB
  })

  const usableW = Math.max(200, vpW - safePadX * 2)
  const usableH = Math.max(160, vpH - safeTop - safeBottom)
  const acceptedIds = [sortedCandidates[0]]
  for (let i = 1; i < sortedCandidates.length; i += 1) {
    const trial = acceptedIds.concat([sortedCandidates[i]])
    const b = computeBoundsOfNodes(positions, trial)
    const neededZ = Math.min(usableW / Math.max(1, b.width), usableH / Math.max(1, b.height))
    if (neededZ >= MIN_COMFORT_ZOOM) acceptedIds.push(sortedCandidates[i])
  }

  // Direct fallback when explicitly hopping to an off-screen outlier (or clicked off-screen)
  if (!acceptedIds.includes(clickedId) && (forceEnsureTarget || !isRectInside(cRect, camera))) {
    const z = railMode
      ? camera.zoom >= MIN_COMFORT_ZOOM && camera.zoom <= 1.08
        ? camera.zoom
        : 0.84
      : clampZoom(camera.zoom < LOD_EXIT_ZOOM ? 0.86 : camera.zoom, MIN_COMFORT_ZOOM, MAX_COMFORT_ZOOM)
    return {
      target: {
        wx: cRect.x + cRect.width / 2,
        wy: cRect.y + cRect.height / 2 + (safeBottom - safeTop) / 2 / z,
        zoom: z,
      },
      acceptedIds: [clickedId],
    }
  }

  // Viewport deadband: skip movement when non-rail target cluster is already cleanly visible at comfortable zoom
  const inComfortBand = camera.zoom >= MIN_COMFORT_ZOOM && camera.zoom <= 1.12
  const allAlreadyVisible = acceptedIds.every((id) => isRectInside(positions[id], camera))
  if (!railMode && inComfortBand && allAlreadyVisible) {
    return null
  }

  const bounds = computeBoundsOfNodes(positions, acceptedIds)
  const fitZ = Math.min(usableW / Math.max(1, bounds.width), usableH / Math.max(1, bounds.height))
  let targetZoom
  if (railMode) {
    if (camera.zoom >= MIN_COMFORT_ZOOM && camera.zoom <= 1.08) {
      targetZoom = camera.zoom
    } else {
      targetZoom = clampZoom(Math.min(0.88, fitZ), MIN_COMFORT_ZOOM, MAX_COMFORT_ZOOM)
    }
  } else if (camera.zoom >= MIN_COMFORT_ZOOM && camera.zoom <= MAX_COMFORT_ZOOM && camera.zoom <= fitZ) {
    targetZoom = camera.zoom
  } else {
    targetZoom = clampZoom(fitZ, MIN_COMFORT_ZOOM, MAX_COMFORT_ZOOM)
  }

  const wy = bounds.cy + (safeBottom - safeTop) / 2 / targetZoom
  return {
    target: { wx: bounds.cx, wy, zoom: targetZoom },
    acceptedIds,
  }
}

/** Resolve source & destination endpoints when user clicks a straight cord or capsule label. */
export function resolveEdgeHopEndpoints(edge, ctx = {}) {
  if (!edge || !edge.fromNodeId || !edge.toNodeId) return null
  const positions = ctx.positions || {}
  const rFrom = positions[edge.fromNodeId]
  const rTo = positions[edge.toNodeId]
  if (!rFrom || !rTo) return null

  const camera = ctx.camera || { x: 0, y: 0, zoom: 1 }
  const vpW = Math.max(200, Number(ctx.viewportWidth) || 800)
  const vpH = Math.max(160, Number(ctx.viewportHeight) || 500)
  const selectedNodeId = String(ctx.selectedNodeId || '')
  const pFrom = pinCenterOfRect(rFrom)
  const pTo = pinCenterOfRect(rTo)

  const isOnScreen = (p) => {
    const sx = camera.x + p.x * camera.zoom
    const sy = camera.y + p.y * camera.zoom
    return sx >= 24 && sx <= vpW - 24 && sy >= 24 && sy <= vpH - 24
  }

  let srcId
  let destId
  if (selectedNodeId === edge.fromNodeId) {
    srcId = edge.fromNodeId
    destId = edge.toNodeId
  } else if (selectedNodeId === edge.toNodeId) {
    srcId = edge.toNodeId
    destId = edge.fromNodeId
  } else {
    const fromOn = isOnScreen(pFrom)
    const toOn = isOnScreen(pTo)
    if (!fromOn && toOn) {
      srcId = edge.toNodeId
      destId = edge.fromNodeId
    } else if (fromOn && !toOn) {
      srcId = edge.fromNodeId
      destId = edge.toNodeId
    } else {
      const clickWx = ((Number(ctx.clickLocalX) || vpW / 2) - camera.x) / camera.zoom
      const clickWy = ((Number(ctx.clickLocalY) || vpH / 2) - camera.y) / camera.zoom
      const dFrom = Math.hypot(pFrom.x - clickWx, pFrom.y - clickWy)
      const dTo = Math.hypot(pTo.x - clickWx, pTo.y - clickWy)
      if (dTo > dFrom + 12) {
        srcId = edge.fromNodeId
        destId = edge.toNodeId
      } else {
        srcId = edge.toNodeId
        destId = edge.fromNodeId
      }
    }
  }

  const srcPin = pinCenterOfRect(positions[srcId])
  const destPin = pinCenterOfRect(positions[destId])
  return {
    srcId,
    destId,
    srcPin,
    destPin,
    destWasOffScreen: !isOnScreen(destPin),
  }
}

function getStorage(explicit) {
  if (explicit) return explicit
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  } catch {
    /* ignore */
  }
  return null
}

export function loadBoardPrefs(boardId, storageOverride) {
  const cleanId = String(boardId || '').trim()
  const store = getStorage(storageOverride)
  if (!cleanId || !store) return null
  try {
    const raw = store.getItem(`${UPSTREAM_PREFS_PREFIX}${cleanId}`)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    return {
      layoutMode: parsed.layoutMode === 'wings' || parsed.layoutMode === 'layered' ? parsed.layoutMode : 'radial',
      knownMode: parsed.knownMode === 'hide' || parsed.knownMode === 'show' ? parsed.knownMode : 'dim',
      hiddenNodeIds: Array.isArray(parsed.hiddenNodeIds) ? parsed.hiddenNodeIds.filter(Boolean).map(String) : [],
      unhiddenNodeIds: Array.isArray(parsed.unhiddenNodeIds) ? parsed.unhiddenNodeIds.filter(Boolean).map(String) : [],
      minimapCollapsed: Boolean(parsed.minimapCollapsed),
      migratedRadial: Boolean(parsed.migratedRadial),
      exactCamera:
        parsed.exactCamera && typeof parsed.exactCamera === 'object'
          ? {
              x: Number(parsed.exactCamera.x) || 0,
              y: Number(parsed.exactCamera.y) || 0,
              zoom: clampZoom(parsed.exactCamera.zoom || 1),
              userAdjusted: Boolean(parsed.exactCamera.userAdjusted),
            }
          : null,
    }
  } catch {
    return null
  }
}

export function saveBoardPrefs(boardId, patch, storageOverride) {
  const cleanId = String(boardId || '').trim()
  const store = getStorage(storageOverride)
  if (!cleanId || !store) return null
  const prev = loadBoardPrefs(cleanId, store) || {
    layoutMode: 'radial',
    knownMode: 'dim',
    hiddenNodeIds: [],
    unhiddenNodeIds: [],
    minimapCollapsed: false,
    migratedRadial: true,
    exactCamera: null,
  }
  const next = Object.assign({}, prev, patch || {})
  try {
    store.setItem(`${UPSTREAM_PREFS_PREFIX}${cleanId}`, JSON.stringify(next))
    return next
  } catch {
    return null
  }
}

export function clearAllBoardPrefs(storageOverride) {
  const store = getStorage(storageOverride)
  if (!store) return 0
  let cleared = 0
  try {
    const keys = []
    for (let i = 0; i < store.length; i += 1) {
      const k = store.key(i)
      if (typeof k === 'string' && k.startsWith(UPSTREAM_PREFS_PREFIX)) keys.push(k)
    }
    for (const k of keys) {
      store.removeItem(k)
      cleared += 1
    }
  } catch {
    /* ignore */
  }
  return cleared
}

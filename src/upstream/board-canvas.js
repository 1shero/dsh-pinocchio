/**
 * Interactive 2D Upstream Evidence Wall canvas (`src/upstream/board-canvas.js`):
 * - Classic Card Aesthetic: left semantic color stripe (4px origin / 3.5px upstream), NO top-center pin dots,
 *   native Emoji icons + top-right semantic pill badge, uniform upstream card width (290px),
 *   and detailed Origin focal card (364px) with dark-inset selection quote box + full context summary
 * - Default Left -> Right anti-overlap column layout (`layered`), plus Wings & Radial presets + 6.5s Undo Arrange
 * - Smooth non-overlapping cubic Bezier curves with distributed target-edge arrivals & clickable capsule labels
 * - Cascading upstream hide (zero orphan cards) + click-host Peek Reveal restoring the entire hidden branch
 * - Single drag, Shift/handle subtree branch drag, marquee multi-select batch drag, 6px snap guides
 * - 2-stage Semantic Zoom (LOD) with hysteresis (<0.60 / >=0.66), locked `--card-h` & enlarged Emoji + Badge + Title
 * - Anti-motion-sickness camera choreography: world-locked dot grid, Bezier rail hop w/ traveling anchor bead, & Minimap
 * - NEVER applies `backdrop-filter` to `.fm-upstream-card` (pitfalls.md #24)
 * - Zero module-level mutable state.
 */
import {
  UPSTREAM_CARD_HEIGHT,
  UPSTREAM_CARD_WIDTH,
  UPSTREAM_ORIGIN_WIDTH,
  collectConnectedChain,
  collectUpstreamSubtree,
  computeBezierEdges,
  computeBoardLayout,
  cubicPoint,
  estimateCardSize,
  rectsOverlap,
  resolveEvidenceWallVisibility,
  tierOfDepth,
} from './layout.js'
import {
  CAMERA_MAX_ZOOM,
  CAMERA_MIN_ZOOM,
  camToWorldCenter,
  clampCameraPan,
  computeBoundsOfNodes,
  computeCardFocusPlan,
  computeFitWorldTarget,
  computeLodMetrics,
  computeWorldGridMetrics,
  computeZoomAroundPoint,
  loadBoardPrefs,
  resolveEdgeHopEndpoints,
  resolveLodMode,
  saveBoardPrefs,
  worldCenterToCam,
} from './camera.js'
import { formatSourceCoord } from './format.js'
import { usePresence } from '../ui/presence.js'
import {
  fitViewSvg,
  focusCardSvg,
  gridViewSvg,
  handPanSvg,
  marqueeSelectSvg,
  minimapSvg,
  originStarSvg,
} from '../ui/chrome-icons.js'

const VIEWPORT_PERSIST_DEBOUNCE_MS = 350
const SNAP_THRESHOLD_PX = 6
const UNDO_ARRANGE_TTL_MS = 6500
const MINIMAP_W = 164
const MINIMAP_H = 108
const MINIMAP_PAD = 10
const CODE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|css|scss|less|html?|json|ya?ml|toml|sql|sh|bash|ps1|bat|vue|svelte)$/i

export const UPSTREAM_KIND_META = Object.freeze({
  origin: Object.freeze({
    icon: '★',
    label: '原点',
    cls: 'is-origin',
    subtag: '',
    colorVar: 'var(--up-stripe-origin)',
  }),
  local: Object.freeze({
    icon: '📍',
    label: '原文铁证',
    cls: 'is-local',
    subtag: '一手原文佐证',
    colorVar: 'var(--up-stripe-local)',
  }),
  concept: Object.freeze({
    icon: '🧱',
    label: '前置概念',
    cls: 'is-concept',
    subtag: '核心逻辑推演',
    colorVar: 'var(--up-stripe-concept)',
  }),
  assumption: Object.freeze({
    icon: '🏛️',
    label: '基础假设',
    cls: 'is-assumption',
    subtag: '基础假设前提',
    colorVar: 'var(--up-stripe-assumption)',
  }),
  context: Object.freeze({
    icon: '🌐',
    label: '语境目的',
    cls: 'is-context',
    subtag: '背景语境补充',
    colorVar: 'var(--up-stripe-context)',
  }),
  audit: Object.freeze({
    icon: '⚠️',
    label: '审计红线',
    cls: 'is-audit',
    subtag: '逻辑审视提示',
    colorVar: 'var(--up-stripe-audit)',
  }),
})

export const UPSTREAM_EDGE_META = Object.freeze({
  define: Object.freeze({ label: '定义构成', cls: 'is-define' }),
  prove: Object.freeze({ label: '证据推导', cls: 'is-prove' }),
  context: Object.freeze({ label: '语境动机', cls: 'is-context' }),
  conflict: Object.freeze({ label: '隐含前提/冲突', cls: 'is-conflict' }),
  bridge: Object.freeze({ label: '经已知桥接', cls: 'is-bridge' }),
})

const KNOWN_MODE_CYCLE = Object.freeze(['dim', 'hide', 'show'])
const KNOWN_MODE_LABEL = Object.freeze({
  dim: '已知: 淡化',
  hide: '已知: 隐藏',
  show: '已知: 显示',
})
const LAYOUT_PRESETS = Object.freeze([
  Object.freeze({ id: 'layered', label: '左→右分层', tag: '默认' }),
  Object.freeze({ id: 'wings', label: '左右双翼', tag: '分翼' }),
  Object.freeze({ id: 'radial', label: '中心放射', tag: '放射' }),
])

function isCodeOriginBoard(board) {
  if (!board || typeof board !== 'object') return false
  if (board.originSurface === 'diff' || board.originSurface === 'code') return true
  const name = String(board.originFileName || board.originFilePath || '')
  return CODE_EXT_RE.test(name)
}

function clampNum(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v))
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

function easeOutCubic(t) {
  return 1 - (1 - t) * (1 - t) * (1 - t)
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}

function uniquePush(list, id) {
  const arr = Array.isArray(list) ? list : []
  return arr.includes(id) ? arr : arr.concat([id])
}

function removeFromList(list, id) {
  const arr = Array.isArray(list) ? list : []
  return arr.filter((x) => x !== id)
}

function normalizePrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    layoutMode: src.layoutMode === 'wings' || src.layoutMode === 'radial' ? src.layoutMode : 'layered',
    knownMode: src.knownMode === 'hide' || src.knownMode === 'show' ? src.knownMode : 'dim',
    hiddenNodeIds: Array.isArray(src.hiddenNodeIds) ? src.hiddenNodeIds.filter(Boolean) : [],
    unhiddenNodeIds: Array.isArray(src.unhiddenNodeIds) ? src.unhiddenNodeIds.filter(Boolean) : [],
    minimapCollapsed: Boolean(src.minimapCollapsed),
    migratedRadial: Boolean(src.migratedRadial),
    exactCamera:
      src.exactCamera &&
      Number.isFinite(Number(src.exactCamera.x)) &&
      Number.isFinite(Number(src.exactCamera.y)) &&
      Number.isFinite(Number(src.exactCamera.zoom))
        ? {
            x: Number(src.exactCamera.x),
            y: Number(src.exactCamera.y),
            zoom: clampNum(Number(src.exactCamera.zoom), CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM),
            userAdjusted: Boolean(src.exactCamera.userAdjusted),
          }
        : null,
  }
}

function computeSnapOffset(anchorRect, targetX, targetY, otherRects) {
  const w = anchorRect.width
  const h = anchorRect.height
  const axList = [targetX, targetX + w / 2, targetX + w]
  const ayList = [targetY, targetY + h / 2, targetY + h]
  let bestDx = 0
  let bestAbsX = SNAP_THRESHOLD_PX + 1
  let guideX = null
  let bestDy = 0
  let bestAbsY = SNAP_THRESHOLD_PX + 1
  let guideY = null

  for (const r of otherRects) {
    const oxList = [r.x, r.x + r.width / 2, r.x + r.width]
    const oyList = [r.y, r.y + r.height / 2, r.y + r.height]
    for (const ax of axList) {
      for (const ox of oxList) {
        const diff = ox - ax
        const abs = Math.abs(diff)
        if (abs <= SNAP_THRESHOLD_PX && abs < bestAbsX) {
          bestAbsX = abs
          bestDx = diff
          guideX = ox
        }
      }
    }
    for (const ay of ayList) {
      for (const oy of oyList) {
        const diff = oy - ay
        const abs = Math.abs(diff)
        if (abs <= SNAP_THRESHOLD_PX && abs < bestAbsY) {
          bestAbsY = abs
          bestDy = diff
          guideY = oy
        }
      }
    }
  }
  return {
    dx: guideX != null ? bestDx : 0,
    dy: guideY != null ? bestDy : 0,
    guides: {
      v: guideX != null ? [guideX] : [],
      h: guideY != null ? [guideY] : [],
    },
  }
}

export function createUpstreamBoardCanvas(deps = {}) {
  const h = deps.h
  const React = deps.React
  const shield = deps.shield || null
  const storage = deps.storage !== undefined ? deps.storage : undefined

  function UpstreamBoardCanvas(props) {
    const board = props.board || {}
    const boardId = String(board.boardId || 'board')
    const allNodes = Array.isArray(props.nodes) ? props.nodes : []
    const allEdges = Array.isArray(props.edges) ? props.edges : []
    const auditEnabled = Boolean(board.auditEnabled)
    const originNodeId = String(board.originNodeId || 'origin')
    const selectedNodeId = String(props.selectedNodeId || '')
    const drawerOpen = Boolean(props.drawerOpen)
    const busy = Boolean(props.busy)
    const isTopFloat = props.isTopFloat !== false
    const lastExpandMeta = props.lastExpandMeta || null

    const onSelectNode = typeof props.onSelectNode === 'function' ? props.onSelectNode : () => {}
    const onEnterFocus = typeof props.onEnterFocus === 'function' ? props.onEnterFocus : () => {}
    const onCloseDrawer = typeof props.onCloseDrawer === 'function' ? props.onCloseDrawer : () => {}
    const onMoveNode = typeof props.onMoveNode === 'function' ? props.onMoveNode : () => {}
    const onMoveNodes =
      typeof props.onMoveNodes === 'function'
        ? props.onMoveNodes
        : (list) => {
            for (const item of Array.isArray(list) ? list : []) {
              if (item && item.nodeId) onMoveNode(item.nodeId, item.posX, item.posY)
            }
          }
    const onToggleCollapseBranch =
      typeof props.onToggleCollapseBranch === 'function' ? props.onToggleCollapseBranch : () => {}
    const onAutoArrange = typeof props.onAutoArrange === 'function' ? props.onAutoArrange : () => {}
    const onExpandNode = typeof props.onExpandNode === 'function' ? props.onExpandNode : () => {}
    const onToggleUnderstood = typeof props.onToggleUnderstood === 'function' ? props.onToggleUnderstood : () => {}
    const onDeleteNode = typeof props.onDeleteNode === 'function' ? props.onDeleteNode : () => {}
    const onJumpToSource = typeof props.onJumpToSource === 'function' ? props.onJumpToSource : () => {}
    const onViewportChange = typeof props.onViewportChange === 'function' ? props.onViewportChange : () => {}

    // Client-side board preferences (layout preset, known-clue mode/overrides, minimap, exact zoom)
    const [prefs, setPrefs] = React.useState(() => normalizePrefs(loadBoardPrefs(boardId, storage)))

    const initCam = (() => {
      if (prefs.exactCamera) return prefs.exactCamera
      const vp = board.viewport && typeof board.viewport === 'object' ? board.viewport : null
      if (vp && Number.isFinite(Number(vp.zoom))) {
        return {
          x: Number(vp.x) || 0,
          y: Number(vp.y) || 0,
          zoom: clampNum(Number(vp.zoom) || 1, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM),
        }
      }
      return { x: 0, y: 0, zoom: 1 }
    })()

    const [camera, setCamera] = React.useState(initCam)
    const [lodMode, setLodMode] = React.useState(() => resolveLodMode('detail', initCam.zoom))
    const [toolMode, setToolMode] = React.useState('pan')
    const [spacePanHeld, setSpacePanHeld] = React.useState(false)
    const [peekHostNodeId, setPeekHostNodeId] = React.useState('')
    const [multiSelectedIds, setMultiSelectedIds] = React.useState([])
    const [hoveredEdgeId, setHoveredEdgeId] = React.useState('')
    const [railEdgeId, setRailEdgeId] = React.useState('')
    const [dragOverrides, setDragOverrides] = React.useState(null) // { [nodeId]: { x, y } }
    const [dragBadgeText, setDragBadgeText] = React.useState('')
    const [snapGuides, setSnapGuides] = React.useState({ v: [], h: [] })
    const [marqueeBox, setMarqueeBox] = React.useState(null) // { x1, y1, x2, y2 }
    const [arrangeMenuOpen, setArrangeMenuOpen] = React.useState(false)
    const [undoArrange, setUndoArrange] = React.useState(null) // { modeLabel, prevLayoutMode, snapshot }
    const [followUpDraft, setFollowUpDraft] = React.useState('')
    const [vpSize, setVpSize] = React.useState({ w: 760, h: 460 })

    const selectedNodeForPres = allNodes.find((n) => n && n.nodeId === selectedNodeId) || null
    const drawerPres = usePresence(React, Boolean(drawerOpen && selectedNodeForPres), 160, selectedNodeForPres)

    // Refs for zero-lag imperative camera, grid, rail bead, ResizeObserver & cleanup
    const boardElRef = React.useRef(null)
    const stageElRef = React.useRef(null)
    const minimapElRef = React.useRef(null)
    const railBeadHaloRef = React.useRef(null)
    const railBeadCoreRef = React.useRef(null)
    const railInitPosRef = React.useRef({ x: 0, y: 0 })
    const cardElsRef = React.useRef({})
    const measuredHeightsRef = React.useRef({})
    const dragCleanupRef = React.useRef(null)
    const animRafRef = React.useRef(0)
    const arrangeRafRef = React.useRef(0)
    const viewportTimerRef = React.useRef(null)
    const undoTimerRef = React.useRef(null)
    const initialFitDoneRef = React.useRef(false)
    const sawBusyPlaceholderRef = React.useRef(false)
    const lastExpandNonceRef = React.useRef(0)
    const cameraRef = React.useRef(camera)
    const lodModeRef = React.useRef(lodMode)
    const vpSizeRef = React.useRef(vpSize)
    const prefsRef = React.useRef(prefs)
    const isTopFloatRef = React.useRef(isTopFloat)
    const drawerOpenRef = React.useRef(drawerOpen)
    const busyRef = React.useRef(busy)
    const onViewportChangeRef = React.useRef(onViewportChange)
    const onCloseDrawerRef = React.useRef(onCloseDrawer)

    cameraRef.current = camera
    lodModeRef.current = lodMode
    vpSizeRef.current = vpSize
    prefsRef.current = prefs
    isTopFloatRef.current = isTopFloat
    drawerOpenRef.current = drawerOpen
    busyRef.current = busy
    onViewportChangeRef.current = onViewportChange
    onCloseDrawerRef.current = onCloseDrawer

    const updatePrefs = React.useCallback(
      (patchObj) => {
        setPrefs((prev) => {
          const next = normalizePrefs(Object.assign({}, prev, patchObj))
          prefsRef.current = next
          saveBoardPrefs(boardId, patchObj, storage)
          return next
        })
      },
      [boardId],
    )

    // Visibility resolution (audit gate + collapsedBranch + knownMode/individual hide + peek reveal + bridge cords)
    const hiddenSet = React.useMemo(() => new Set(prefs.hiddenNodeIds), [prefs.hiddenNodeIds])
    const unhiddenSet = React.useMemo(() => new Set(prefs.unhiddenNodeIds), [prefs.unhiddenNodeIds])

    const vis = React.useMemo(
      () =>
        resolveEvidenceWallVisibility(allNodes, allEdges, {
          auditEnabled,
          knownMode: prefs.knownMode,
          hiddenNodeIds: hiddenSet,
          unhiddenNodeIds: unhiddenSet,
          peekHostNodeId,
          originNodeId,
        }),
      [allNodes, allEdges, auditEnabled, prefs.knownMode, hiddenSet, unhiddenSet, peekHostNodeId, originNodeId],
    )

    const {
      visibleNodes,
      visibleEdges,
      collapsedCounts,
      tuckedByParent,
      tuckedTotalByParent,
      tuckedRootSet,
      peekedSet,
      depthOf,
    } = vis

    const originSelectionText = String(board.originSelection || '').trim()
    const hasOriginSelection = Boolean(originSelectionText)
    const isCodeOrigin = isCodeOriginBoard(board)

    // Compute world layout (honoring persisted coords cleanly; auto-arranges only nodes missing coords)
    const layout = React.useMemo(
      () =>
        computeBoardLayout(vis.baseNodes, vis.baseEdges, {
          originNodeId,
          mode: prefs.layoutMode,
          forceAuto: false,
          nodeSizes: measuredHeightsRef.current,
          hasOriginSelection,
        }),
      [vis.baseNodes, vis.baseEdges, originNodeId, prefs.layoutMode, hasOriginSelection],
    )

    // Merge real-time drag overrides + measured heights into active positions map
    const positions = React.useMemo(() => {
      const out = {}
      for (const n of visibleNodes) {
        const base = layout.positions[n.nodeId]
        const d = depthOf.has(n.nodeId) ? depthOf.get(n.nodeId) : Number(n.depth) || 1
        const est = estimateCardSize(n, d, { hasOriginSelection })
        const mh = measuredHeightsRef.current[n.nodeId]
        const width = (base && base.width) || est.width
        const height = Number.isFinite(mh) && mh > 40 ? mh : (base && base.height) || est.height
        const ov = dragOverrides && dragOverrides[n.nodeId]
        out[n.nodeId] = {
          x: ov ? ov.x : base ? base.x : 0,
          y: ov ? ov.y : base ? base.y : 0,
          width,
          height,
          depth: d,
        }
      }
      return out
    }, [visibleNodes, layout.positions, depthOf, dragOverrides, hasOriginSelection])

    const positionsRef = React.useRef(positions)
    const layoutPositionsRef = React.useRef(layout.positions)
    const visRef = React.useRef(vis)
    positionsRef.current = positions
    layoutPositionsRef.current = layout.positions
    visRef.current = vis

    const visibleNodeIdSet = React.useMemo(() => new Set(visibleNodes.map((n) => n.nodeId)), [visibleNodes])

    // Smooth anti-overlap cubic Bezier curves with distributed target-edge arrivals
    const routedEdges = React.useMemo(
      () => computeBezierEdges(visibleEdges, positions, depthOf),
      [visibleEdges, positions, depthOf],
    )
    const routedEdgesRef = React.useRef(routedEdges)
    routedEdgesRef.current = routedEdges

    // Highlight chain for currently focused/selected node
    const focusChain = React.useMemo(() => {
      if (!selectedNodeId || !visibleNodeIdSet.has(selectedNodeId)) return null
      return collectConnectedChain(selectedNodeId, visibleEdges)
    }, [selectedNodeId, visibleNodeIdSet, visibleEdges])

    const hoveredEdgeObj = React.useMemo(
      () => (hoveredEdgeId ? visibleEdges.find((e) => e.edgeId === hoveredEdgeId) || null : null),
      [hoveredEdgeId, visibleEdges],
    )

    const markerScope = String(boardId).replace(/[^A-Za-z0-9_-]/g, '_')
    const proveMarkerId = `up-arrow-prove-${markerScope}`
    const conflictMarkerId = `up-arrow-conflict-${markerScope}`

    // Imperative DOM sync for camera + world-locked rigid grid (keeps 60fps smooth with zero React thrash)
    const applyCameraDom = React.useCallback((cam) => {
      const nextLod = resolveLodMode(lodModeRef.current, cam.zoom)
      const lodMetrics = computeLodMetrics(cam.zoom)
      if (stageElRef.current) {
        stageElRef.current.style.transform = `translate3d(${cam.x}px, ${cam.y}px, 0) scale(${cam.zoom})`
        stageElRef.current.style.setProperty('--lod-fs-origin', `${lodMetrics.fsOrigin}px`)
        stageElRef.current.style.setProperty('--lod-fs-card', `${lodMetrics.fsCard}px`)
        stageElRef.current.style.setProperty('--lod-pill-scale', String(lodMetrics.pillScale))
      }
      if (boardElRef.current) {
        const gm = computeWorldGridMetrics(cam)
        boardElRef.current.style.backgroundSize = `${gm.screenStep}px ${gm.screenStep}px`
        boardElRef.current.style.backgroundPosition = `${gm.bgX}px ${gm.bgY}px`
        if (boardElRef.current.classList) {
          boardElRef.current.classList.toggle('is-lod-overview', nextLod === 'overview')
        }
      }
      if (nextLod !== lodModeRef.current) {
        lodModeRef.current = nextLod
        setLodMode(nextLod)
      }
    }, [])

    const scheduleViewportCommit = React.useCallback(
      (cam, userAdjusted = true) => {
        if (viewportTimerRef.current) {
          clearTimeout(viewportTimerRef.current)
          viewportTimerRef.current = null
        }
        const savedCam = Object.assign({}, cam, { userAdjusted: Boolean(userAdjusted) })
        prefsRef.current = Object.assign({}, prefsRef.current, { exactCamera: savedCam })
        viewportTimerRef.current = setTimeout(() => {
          viewportTimerRef.current = null
          saveBoardPrefs(boardId, { exactCamera: savedCam }, storage)
          if (typeof onViewportChangeRef.current === 'function') {
            onViewportChangeRef.current({
              x: Math.round(cam.x),
              y: Math.round(cam.y),
              zoom: Math.round(clampNum(cam.zoom, 0.5, 1.6) * 100) / 100,
            })
          }
        }, VIEWPORT_PERSIST_DEBOUNCE_MS)
      },
      [boardId],
    )

    const cancelCameraAnim = React.useCallback(() => {
      if (animRafRef.current && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(animRafRef.current)
      }
      animRafRef.current = 0
      setRailEdgeId('')
    }, [])

    const commitCameraNow = React.useCallback(
      (nextCam, persist = true, userAdjusted = true) => {
        const bounds = computeBoundsOfNodes(positionsRef.current)
        const vp = vpSizeRef.current
        const clamped = clampCameraPan(
          {
            x: Number(nextCam.x) || 0,
            y: Number(nextCam.y) || 0,
            zoom: clampNum(Number(nextCam.zoom) || 1, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM),
          },
          bounds,
          vp.w,
          vp.h,
        )
        cameraRef.current = clamped
        applyCameraDom(clamped)
        setCamera(clamped)
        if (persist) scheduleViewportCommit(clamped, userAdjusted)
        return clamped
      },
      [applyCameraDom, scheduleViewportCommit],
    )

    // World-space straight-line interruptible camera choreography (anti-motion-sickness!)
    const animateCameraToWorld = React.useCallback(
      (targetWorld, options = {}) => {
        if (!targetWorld) return
        cancelCameraAnim()
        const vp = vpSizeRef.current
        const targetVpW = options.viewportWidth || vp.w
        const targetVpH = options.viewportHeight || vp.h
        const goalCam = worldCenterToCam(targetWorld, targetVpW, targetVpH)
        const duration = Number(options.duration) || 340
        const rail = options.rail || null
        const shouldPersist = Boolean(options.persist)

        if (options.animate === false || prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
          commitCameraNow(goalCam, shouldPersist, shouldPersist)
          return
        }

        // Convert starting camera in the SAME target viewport frame so drawer mounting causes 0px Frame-1 jump!
        const startWorld = camToWorldCenter(cameraRef.current, targetVpW, targetVpH)
        const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now()
        const easeFn = rail ? easeInOutCubic : easeOutCubic

        if (rail) {
          const startPt = rail.p1 && rail.p2 ? (rail.reverse ? rail.p2 : rail.p1) : { x: rail.x1 || 0, y: rail.y1 || 0 }
          railInitPosRef.current = { x: startPt.x, y: startPt.y }
          setRailEdgeId(rail.edgeId)
        }

        const step = (nowTs) => {
          const elapsed = nowTs - startTime
          const rawT = clampNum(elapsed / duration, 0, 1)
          const t = easeFn(rawT)
          const curWorld = {
            wx: startWorld.wx + (targetWorld.wx - startWorld.wx) * t,
            wy: startWorld.wy + (targetWorld.wy - startWorld.wy) * t,
            zoom: startWorld.zoom + (targetWorld.zoom - startWorld.zoom) * t,
          }
          const curCam = worldCenterToCam(curWorld, targetVpW, targetVpH)
          cameraRef.current = curCam
          applyCameraDom(curCam)
          if (rail) {
            let pt
            if (rail.p1 && rail.c1 && rail.c2 && rail.p2) {
              pt = rail.reverse
                ? cubicPoint(rail.p2, rail.c2, rail.c1, rail.p1, t)
                : cubicPoint(rail.p1, rail.c1, rail.c2, rail.p2, t)
            } else {
              pt = {
                x: (rail.x1 || 0) + ((rail.x2 || 0) - (rail.x1 || 0)) * t,
                y: (rail.y1 || 0) + ((rail.y2 || 0) - (rail.y1 || 0)) * t,
              }
            }
            const bx = String(pt.x)
            const by = String(pt.y)
            if (railBeadHaloRef.current) {
              railBeadHaloRef.current.setAttribute('cx', bx)
              railBeadHaloRef.current.setAttribute('cy', by)
            }
            if (railBeadCoreRef.current) {
              railBeadCoreRef.current.setAttribute('cx', bx)
              railBeadCoreRef.current.setAttribute('cy', by)
            }
          }
          if (rawT < 1) {
            animRafRef.current = requestAnimationFrame(step)
          } else {
            animRafRef.current = 0
            if (rail) setRailEdgeId('')
            commitCameraNow(worldCenterToCam(targetWorld, targetVpW, targetVpH), shouldPersist, shouldPersist)
          }
        }
        animRafRef.current = requestAnimationFrame(step)
      },
      [applyCameraDom, cancelCameraAnim, commitCameraNow],
    )

    const fitVisibleNodes = React.useCallback(
      (animate = true, ids = null, options = {}) => {
        const pos = positionsRef.current
        const bounds = computeBoundsOfNodes(pos, ids)
        if (!bounds) return
        const vp = vpSizeRef.current
        const target = computeFitWorldTarget(bounds, vp.w, vp.h, {
          minimapCollapsed: prefsRef.current.minimapCollapsed,
        })
        animateCameraToWorld(target, {
          animate,
          duration: 360,
          persist: Boolean(options.persist),
        })
      },
      [animateCameraToWorld],
    )

    const focusOrigin = React.useCallback(
      (animate = true, options = {}) => {
        const rect = positionsRef.current[originNodeId]
        if (!rect) return
        animateCameraToWorld(
          {
            wx: rect.x + rect.width / 2,
            wy: rect.y + rect.height / 2,
            zoom: 1,
          },
          { animate, duration: 320, persist: Boolean(options.persist) },
        )
      },
      [animateCameraToWorld, originNodeId],
    )

    const focusNodeCamera = React.useCallback(
      (nodeId, options = {}) => {
        const vp = vpSizeRef.current
        const effW = options.willOpenDrawer && !drawerOpenRef.current ? Math.max(320, vp.w - 280) : vp.w
        const vState = visRef.current
        const extraIds = new Set()
        if (options.peekedNodeIds) {
          for (const id of options.peekedNodeIds) extraIds.add(id)
        }
        if (options.extraVisibleIds) {
          for (const id of options.extraVisibleIds) extraIds.add(id)
        }
        let effPositions = positionsRef.current
        let effVisibleIds = new Set(vState.visibleNodes.map((n) => n.nodeId))
        let effVisibleEdges = vState.visibleEdges
        if (extraIds.size > 0) {
          effPositions = Object.assign({}, positionsRef.current)
          for (const id of extraIds) {
            effVisibleIds.add(id)
            if (!effPositions[id] && layoutPositionsRef.current[id]) {
              effPositions[id] = layoutPositionsRef.current[id]
            }
          }
          effVisibleEdges = vState.baseEdges.filter(
            (e) => effVisibleIds.has(e.fromNodeId) && effVisibleIds.has(e.toNodeId),
          )
        }
        const plan = computeCardFocusPlan(nodeId, {
          positions: effPositions,
          visibleEdges: effVisibleEdges,
          visibleNodeIds: effVisibleIds,
          parentOf: vState.parentOf,
          camera: cameraRef.current,
          viewportWidth: effW,
          viewportHeight: vp.h,
          minimapCollapsed: prefsRef.current.minimapCollapsed,
          forceEnsureTarget: Boolean(options.forceEnsureTarget),
          centerTargetDirectly: Boolean(options.centerTargetDirectly),
          railMode: Boolean(options.railMode),
        })
        if (!plan || !plan.target) return
        animateCameraToWorld(plan.target, {
          animate: options.animate !== false,
          duration: options.rail ? 420 : 340,
          viewportWidth: effW,
          viewportHeight: vp.h,
          rail: options.rail || null,
          persist: false,
        })
      },
      [animateCameraToWorld],
    )

    // Measure card heights ONLY in detail mode BEFORE initial Fit & Center so LOD Overview locks `--card-h` accurately
    React.useEffect(() => {
      if (lodMode !== 'detail') return undefined
      const els = cardElsRef.current
      const ids = Object.keys(els)
      const measureAll = () => {
        if (lodModeRef.current !== 'detail') return
        if (
          boardElRef.current &&
          boardElRef.current.classList &&
          boardElRef.current.classList.contains('is-lod-overview')
        ) {
          return
        }
        for (const nid of ids) {
          const dom = els[nid]
          if (dom && dom.offsetHeight > 40) {
            measuredHeightsRef.current[nid] = dom.offsetHeight
            if (dom.style && typeof dom.style.setProperty === 'function') {
              dom.style.setProperty('--card-h', `${dom.offsetHeight}px`)
            }
          }
        }
      }
      measureAll()
      if (typeof ResizeObserver !== 'function') return undefined
      const ro = new ResizeObserver(measureAll)
      for (const nid of ids) {
        if (els[nid]) ro.observe(els[nid])
      }
      return () => ro.disconnect()
    }, [lodMode, visibleNodes])

    // Track real viewport dimensions + initial Fit & Center (waits past 1-node busy placeholder from startBoard!)
    React.useEffect(() => {
      const el = boardElRef.current
      if (!el) return undefined
      const syncSize = () => {
        const w = el.clientWidth || 760
        const hVal = el.clientHeight || 460
        if (w !== vpSizeRef.current.w || hVal !== vpSizeRef.current.h) {
          vpSizeRef.current = { w, h: hVal }
          setVpSize({ w, h: hVal })
        }
        if (!initialFitDoneRef.current && Object.keys(positionsRef.current).length > 0) {
          if (busyRef.current && Object.keys(positionsRef.current).length <= 1) {
            sawBusyPlaceholderRef.current = true
            fitVisibleNodes(false, null, { persist: false })
            return
          }
          initialFitDoneRef.current = true
          const saved = prefsRef.current.exactCamera
          if (saved && saved.userAdjusted) {
            commitCameraNow(saved, false, true)
          } else {
            fitVisibleNodes(false, null, { persist: false })
          }
        }
      }
      syncSize()
      let ro = null
      if (typeof ResizeObserver === 'function') {
        ro = new ResizeObserver(syncSize)
        ro.observe(el)
      }
      return () => {
        if (ro) ro.disconnect()
      }
    }, [boardId, commitCameraNow, fitVisibleNodes])

    // When startBoard transitions from 1-node busy placeholder -> full traced wall, Fit & Center cleanly!
    React.useEffect(() => {
      if (initialFitDoneRef.current) return
      const count = visibleNodes.length
      if (count === 0) return
      if (busy && count <= 1) {
        sawBusyPlaceholderRef.current = true
        fitVisibleNodes(false, null, { persist: false })
        return
      }
      initialFitDoneRef.current = true
      const saved = prefsRef.current.exactCamera
      if (saved && saved.userAdjusted && !sawBusyPlaceholderRef.current) {
        commitCameraNow(saved, false, true)
      } else {
        fitVisibleNodes(sawBusyPlaceholderRef.current, null, { persist: false })
      }
    }, [visibleNodes.length, busy, commitCameraNow, fitVisibleNodes])

    // Post-expand camera framing (when expandNode / auditBoard adds new nodes)
    React.useEffect(() => {
      if (!lastExpandMeta || !lastExpandMeta.nonce || lastExpandMeta.nonce === lastExpandNonceRef.current) return
      lastExpandNonceRef.current = lastExpandMeta.nonce
      const ids = [lastExpandMeta.parentNodeId]
        .concat(lastExpandMeta.addedNodeIds || [])
        .filter((id) => positionsRef.current[id])
      if (ids.length === 0) return
      const vp = vpSizeRef.current
      const bounds = computeBoundsOfNodes(positionsRef.current, ids)
      if (!bounds) return
      const target = computeFitWorldTarget(bounds, vp.w, vp.h, {
        minZoom: 0.76,
        maxZoom: 1.0,
        minimapCollapsed: prefsRef.current.minimapCollapsed,
      })
      animateCameraToWorld(target, { animate: true, duration: 380, persist: false })
    }, [lastExpandMeta, animateCameraToWorld])

    // Cleanup timers, RAF & listeners on unmount
    React.useEffect(() => {
      return () => {
        cancelCameraAnim()
        if (arrangeRafRef.current && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(arrangeRafRef.current)
          arrangeRafRef.current = 0
        }
        if (dragCleanupRef.current) {
          dragCleanupRef.current()
          dragCleanupRef.current = null
        }
        if (viewportTimerRef.current) {
          clearTimeout(viewportTimerRef.current)
          viewportTimerRef.current = null
        }
        if (undoTimerRef.current) {
          clearTimeout(undoTimerRef.current)
          undoTimerRef.current = null
        }
      }
    }, [cancelCameraAnim])

    // Continuous cursor-anchored wheel zoom + Shift+wheel horizontal pan
    React.useEffect(() => {
      const el = boardElRef.current
      if (!el || typeof el.addEventListener !== 'function') return undefined
      const handleWheel = (event) => {
        if (!event) return
        if (typeof event.preventDefault === 'function') event.preventDefault()
        cancelCameraAnim()
        const cur = cameraRef.current
        if (event.shiftKey && !event.ctrlKey && !event.metaKey) {
          const dx = -(event.deltaY || event.deltaX || 0)
          commitCameraNow({ x: cur.x + dx, y: cur.y, zoom: cur.zoom }, true)
          return
        }
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, top: 0 }
        const localX = (event.clientX || 0) - rect.left
        const localY = (event.clientY || 0) - rect.top
        const factor = Math.exp(-clampNum(event.deltaY || 0, -120, 120) * 0.0018)
        const nextZoom = clampNum(cur.zoom * factor, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM)
        const nextCam = computeZoomAroundPoint(cur, nextZoom, localX, localY)
        commitCameraNow(nextCam, true)
      }
      el.addEventListener('wheel', handleWheel, { passive: false })
      return () => el.removeEventListener('wheel', handleWheel)
    }, [cancelCameraAnim, commitCameraNow])

    // Keyboard shortcuts aligned with Spec §4.5.5 (F/0 Fit, H Origin, 1 100%, +/- Zoom, Space Pan, Esc Clear+Close)
    React.useEffect(() => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
      const isEditable = (target) => {
        if (!target) return false
        const tag = String(target.tagName || '').toUpperCase()
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.isContentEditable)
      }
      const onKeyDown = (event) => {
        if (!event || !isTopFloatRef.current || isEditable(event.target)) return
        const boardEl = boardElRef.current
        if (boardEl && typeof document !== 'undefined' && document.activeElement) {
          const active = document.activeElement
          const floatRoot = typeof boardEl.closest === 'function' ? boardEl.closest('.fm-upstream-float') : null
          if (floatRoot && active !== document.body && !floatRoot.contains(active)) return
        }
        const k = event.key
        if (k === ' ') {
          const tag = String((event.target && event.target.tagName) || '').toUpperCase()
          if (tag !== 'BUTTON' && typeof event.preventDefault === 'function') event.preventDefault()
          setSpacePanHeld(true)
          return
        }
        if (k === 'Escape') {
          setArrangeMenuOpen(false)
          setMultiSelectedIds([])
          setPeekHostNodeId('')
          setHoveredEdgeId('')
          if (drawerOpenRef.current && typeof onCloseDrawerRef.current === 'function') onCloseDrawerRef.current()
          return
        }
        if (k === 'f' || k === 'F' || k === '0') {
          fitVisibleNodes(true, null, { persist: true })
          return
        }
        if (k === 'h' || k === 'H') {
          focusOrigin(true, { persist: true })
          return
        }
        if (k === '1') {
          const vp = vpSizeRef.current
          commitCameraNow(computeZoomAroundPoint(cameraRef.current, 1, vp.w / 2, vp.h / 2), true, true)
          return
        }
        if (k === '+' || k === '=') {
          const vp = vpSizeRef.current
          commitCameraNow(
            computeZoomAroundPoint(
              cameraRef.current,
              clampNum(cameraRef.current.zoom * 1.18, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM),
              vp.w / 2,
              vp.h / 2,
            ),
            true,
            true,
          )
          return
        }
        if (k === '-' || k === '_') {
          const vp = vpSizeRef.current
          commitCameraNow(
            computeZoomAroundPoint(
              cameraRef.current,
              clampNum(cameraRef.current.zoom / 1.18, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM),
              vp.w / 2,
              vp.h / 2,
            ),
            true,
            true,
          )
        }
      }
      const onKeyUp = (event) => {
        if (event && event.key === ' ') setSpacePanHeld(false)
      }
      const onBlur = () => setSpacePanHeld(false)
      window.addEventListener('keydown', onKeyDown)
      window.addEventListener('keyup', onKeyUp)
      window.addEventListener('blur', onBlur)
      return () => {
        window.removeEventListener('keydown', onKeyDown)
        window.removeEventListener('keyup', onKeyUp)
        window.removeEventListener('blur', onBlur)
      }
    }, [commitCameraNow, fitVisibleNodes, focusOrigin])

    React.useEffect(() => {
      setFollowUpDraft('')
    }, [selectedNodeId])

    // Selection guard preventing accidental browser text highlight during drag/pan
    const acquireSelectGuard = () => {
      if (typeof document === 'undefined') return () => {}
      const preventSelect = (ev) => {
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault()
      }
      const bodyStyle = document.body && document.body.style ? document.body.style : null
      const prevUserSelect = bodyStyle ? bodyStyle.userSelect : ''
      const prevWebkitSelect = bodyStyle ? bodyStyle.webkitUserSelect : ''
      if (bodyStyle) {
        bodyStyle.userSelect = 'none'
        bodyStyle.webkitUserSelect = 'none'
      }
      if (typeof document.addEventListener === 'function') {
        document.addEventListener('selectstart', preventSelect, true)
      }
      return () => {
        if (typeof document.removeEventListener === 'function') {
          document.removeEventListener('selectstart', preventSelect, true)
        }
        if (bodyStyle) {
          bodyStyle.userSelect = prevUserSelect
          bodyStyle.webkitUserSelect = prevWebkitSelect
        }
      }
    }

    // Individual known-clue hide / restore & understood cleanup helpers
    const handleToggleUnderstood = (nodeId, nextVal) => {
      if (!nextVal) {
        updatePrefs({
          hiddenNodeIds: removeFromList(prefsRef.current.hiddenNodeIds, nodeId),
          unhiddenNodeIds: removeFromList(prefsRef.current.unhiddenNodeIds, nodeId),
        })
      }
      onToggleUnderstood(nodeId, nextVal)
    }

    const collectPeekClusterForHost = (hostId) => {
      const roots = visRef.current.tuckedByParent.get(hostId)
      const out = new Set()
      if (!roots || roots.size === 0) return out
      for (const rId of roots) {
        out.add(rId)
        for (const sid of collectUpstreamSubtree(rId, visRef.current.baseEdges, originNodeId)) {
          if (visRef.current.tuckedKnownSet.has(sid)) out.add(sid)
        }
      }
      return out
    }

    const hideSingleKnownNode = (nodeId) => {
      const nextPatch = {
        hiddenNodeIds: uniquePush(prefsRef.current.hiddenNodeIds, nodeId),
        unhiddenNodeIds: removeFromList(prefsRef.current.unhiddenNodeIds, nodeId),
      }
      if (prefsRef.current.knownMode === 'show') {
        nextPatch.knownMode = 'dim'
      }
      updatePrefs(nextPatch)
      if (
        drawerOpenRef.current &&
        (selectedNodeId === nodeId ||
          collectUpstreamSubtree(nodeId, visRef.current.baseEdges, originNodeId).has(selectedNodeId))
      ) {
        onCloseDrawer()
      }
    }

    const unhideSingleKnownNode = (nodeId) => {
      const nextPatch = {
        hiddenNodeIds: removeFromList(prefsRef.current.hiddenNodeIds, nodeId),
      }
      if (prefsRef.current.knownMode === 'hide') {
        nextPatch.unhiddenNodeIds = uniquePush(prefsRef.current.unhiddenNodeIds, nodeId)
      }
      updatePrefs(nextPatch)
    }

    const handleCardClick = (node) => {
      setArrangeMenuOpen(false)
      const nid = node.nodeId
      const tuckedForNode = tuckedByParent.get(nid)
      const hasTucked = Boolean(tuckedForNode && tuckedForNode.size > 0)
      let nextPeekSet = peekedSet
      if (hasTucked) {
        setPeekHostNodeId(nid)
        nextPeekSet = collectPeekClusterForHost(nid)
      } else if (!peekedSet.has(nid)) {
        setPeekHostNodeId('')
        nextPeekSet = new Set()
      }
      onSelectNode(nid)
      focusNodeCamera(nid, {
        willOpenDrawer: true,
        peekedNodeIds: nextPeekSet,
      })
    }

    const handleKnownPillClick = (event, hostId) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      setArrangeMenuOpen(false)
      if (peekHostNodeId === hostId) {
        setPeekHostNodeId('')
      } else {
        setPeekHostNodeId(hostId)
        onSelectNode(hostId)
        focusNodeCamera(hostId, {
          willOpenDrawer: true,
          peekedNodeIds: collectPeekClusterForHost(hostId),
        })
      }
    }

    // Click Bezier curve or capsule label -> constant-zoom Bezier rail hop with traveling anchor bead
    const handleEdgeHop = (event, edge) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      setArrangeMenuOpen(false)
      const el = boardElRef.current
      const rect =
        el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, top: 0 }
      const localX = event ? (event.clientX || 0) - rect.left : vpSizeRef.current.w / 2
      const localY = event ? (event.clientY || 0) - rect.top : vpSizeRef.current.h / 2
      const hop = resolveEdgeHopEndpoints(edge, {
        selectedNodeId,
        positions: positionsRef.current,
        camera: cameraRef.current,
        viewportWidth: vpSizeRef.current.w,
        viewportHeight: vpSizeRef.current.h,
        clickLocalX: localX,
        clickLocalY: localY,
      })
      if (!hop || !hop.destId) return
      const routedItem = routedEdgesRef.current.find((r) => r && r.edge && r.edge.edgeId === edge.edgeId) || null

      const tucked = tuckedByParent.get(hop.destId)
      if (tucked && tucked.size > 0) setPeekHostNodeId(hop.destId)
      else if (!peekedSet.has(hop.destId)) setPeekHostNodeId('')

      onSelectNode(hop.destId)
      focusNodeCamera(hop.destId, {
        willOpenDrawer: true,
        forceEnsureTarget: true,
        centerTargetDirectly: Boolean(hop.destWasOffScreen),
        railMode: true,
        rail: routedItem
          ? {
              edgeId: edge.edgeId,
              p1: routedItem.p1,
              c1: routedItem.c1,
              c2: routedItem.c2,
              p2: routedItem.p2,
              reverse: hop.destId === edge.fromNodeId,
            }
          : null,
      })
    }

    // Unified Single / Shift-Subtree / Marquee-Batch Card Drag with 6px Snap Guides
    const startCardDrag = (event, node, forceBranch = false) => {
      if (!event || event.button !== 0) return
      const tgt = event.target
      if (!forceBranch && tgt && typeof tgt.closest === 'function' && tgt.closest('button')) return
      event.stopPropagation()
      cancelCameraAnim()

      const anchorRect = positionsRef.current[node.nodeId]
      if (!anchorRect) return
      if (dragCleanupRef.current) dragCleanupRef.current()
      const releaseSelectGuard = acquireSelectGuard()

      const isBranch = Boolean(forceBranch || event.shiftKey)
      let dragIds = [node.nodeId]
      if (isBranch) {
        // Include collapsed & tucked hidden descendants from baseEdges so they travel in lockstep with parent
        const sub = collectUpstreamSubtree(node.nodeId, visRef.current.baseEdges, originNodeId)
        dragIds = [node.nodeId].concat(
          Array.from(sub).filter((id) => positionsRef.current[id] || layoutPositionsRef.current[id]),
        )
      } else if (multiSelectedIds.includes(node.nodeId) && multiSelectedIds.length > 1) {
        dragIds = multiSelectedIds.filter((id) => positionsRef.current[id])
      }
      const dragIdSet = new Set(dragIds)
      const startMap = {}
      for (const id of dragIds) {
        const r = positionsRef.current[id] || layoutPositionsRef.current[id]
        if (r) startMap[id] = { x: r.x, y: r.y, width: r.width, height: r.height }
      }
      const otherRects = Object.entries(positionsRef.current)
        .filter(([id]) => !dragIdSet.has(id))
        .map(([, r]) => r)

      const startClientX = event.clientX
      const startClientY = event.clientY
      const activeZoom = cameraRef.current.zoom || 1
      let moved = false
      let latestOverrides = null
      let done = false

      const onMove = (ev) => {
        const rawDx = (ev.clientX - startClientX) / activeZoom
        const rawDy = (ev.clientY - startClientY) / activeZoom
        if (!moved && Math.hypot(rawDx, rawDy) < 4) return
        if (!moved) {
          moved = true
          if (shield && typeof shield.show === 'function') shield.show('grabbing')
          if (dragIds.length > 1) {
            setDragBadgeText(isBranch ? `拖动支流 (${dragIds.length} 张)` : `批量移动 (${dragIds.length} 张)`)
          }
        }
        let dx = rawDx
        let dy = rawDy
        if (!ev.altKey && otherRects.length > 0) {
          const snap = computeSnapOffset(anchorRect, anchorRect.x + rawDx, anchorRect.y + rawDy, otherRects)
          dx += snap.dx
          dy += snap.dy
          setSnapGuides(snap.guides)
        } else {
          setSnapGuides({ v: [], h: [] })
        }
        const nextOv = {}
        for (const id of dragIds) {
          const base = startMap[id]
          if (!base) continue
          nextOv[id] = { x: Math.round(base.x + dx), y: Math.round(base.y + dy) }
        }
        latestOverrides = nextOv
        setDragOverrides(nextOv)
      }

      const finish = (cancelled) => {
        if (done) return
        done = true
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onCancel)
        releaseSelectGuard()
        if (shield && typeof shield.hide === 'function') shield.hide()
        if (dragCleanupRef.current === onCancel) dragCleanupRef.current = null
        setDragOverrides(null)
        setDragBadgeText('')
        setSnapGuides({ v: [], h: [] })

        if (moved && latestOverrides) {
          if (dragIds.length === 1) {
            const p = latestOverrides[node.nodeId]
            if (p) onMoveNode(node.nodeId, p.x, p.y)
          } else {
            const batch = dragIds
              .map((id) => {
                const p = latestOverrides[id]
                return p ? { nodeId: id, posX: p.x, posY: p.y, posManual: true } : null
              })
              .filter(Boolean)
            if (batch.length > 0) onMoveNodes(batch)
          }
        } else if (!cancelled && !forceBranch) {
          handleCardClick(node)
        }
      }
      const onUp = () => finish(false)
      const onCancel = () => finish(true)
      dragCleanupRef.current = onCancel
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
    }

    // Blank Canvas Pan OR Shift/Select-Mode Marquee Box Selection
    const startCanvasPointerDown = (event) => {
      if (!event || event.button !== 0) return
      if (typeof event.preventDefault === 'function') event.preventDefault()
      cancelCameraAnim()
      if (typeof document !== 'undefined') {
        const active = document.activeElement
        if (active && active !== document.body && typeof active.blur === 'function') {
          const tag = String(active.tagName || '').toUpperCase()
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) {
            active.blur()
          }
        }
      }
      if (dragCleanupRef.current) dragCleanupRef.current()
      const releaseSelectGuard = acquireSelectGuard()

      const useMarquee = !spacePanHeld && (event.shiftKey || toolMode === 'select')
      const boardEl = boardElRef.current
      const boardRect =
        boardEl && typeof boardEl.getBoundingClientRect === 'function'
          ? boardEl.getBoundingClientRect()
          : { left: 0, top: 0 }
      const startClientX = event.clientX
      const startClientY = event.clientY
      const origCam = Object.assign({}, cameraRef.current)
      let moved = false
      let latestCam = origCam
      let latestBox = null
      let done = false

      const onMove = (ev) => {
        const dx = ev.clientX - startClientX
        const dy = ev.clientY - startClientY
        if (!moved && Math.hypot(dx, dy) < 3) return
        if (!moved) {
          moved = true
          if (shield && typeof shield.show === 'function') shield.show(useMarquee ? 'crosshair' : 'grabbing')
        }
        if (useMarquee) {
          const x1 = startClientX - boardRect.left
          const y1 = startClientY - boardRect.top
          const x2 = ev.clientX - boardRect.left
          const y2 = ev.clientY - boardRect.top
          latestBox = {
            x1: Math.min(x1, x2),
            y1: Math.min(y1, y2),
            x2: Math.max(x1, x2),
            y2: Math.max(y1, y2),
          }
          setMarqueeBox(latestBox)
        } else {
          const bounds = computeBoundsOfNodes(positionsRef.current)
          const vp = vpSizeRef.current
          const next = clampCameraPan(
            { x: Math.round(origCam.x + dx), y: Math.round(origCam.y + dy), zoom: origCam.zoom },
            bounds,
            vp.w,
            vp.h,
          )
          latestCam = next
          cameraRef.current = next
          applyCameraDom(next)
        }
      }

      const finish = () => {
        if (done) return
        done = true
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', finish)
        window.removeEventListener('pointercancel', finish)
        window.removeEventListener('blur', finish)
        releaseSelectGuard()
        if (shield && typeof shield.hide === 'function') shield.hide()
        if (dragCleanupRef.current === finish) dragCleanupRef.current = null
        setMarqueeBox(null)

        if (moved) {
          if (useMarquee && latestBox) {
            const cam = cameraRef.current
            const worldBox = {
              x: (latestBox.x1 - cam.x) / cam.zoom,
              y: (latestBox.y1 - cam.y) / cam.zoom,
              width: (latestBox.x2 - latestBox.x1) / cam.zoom,
              height: (latestBox.y2 - latestBox.y1) / cam.zoom,
            }
            const hitIds = Object.entries(positionsRef.current)
              .filter(([, r]) => rectsOverlap(worldBox, r, 0))
              .map(([id]) => id)
            setMultiSelectedIds(hitIds)
          } else {
            commitCameraNow(latestCam, true)
          }
        } else {
          setArrangeMenuOpen(false)
          setMultiSelectedIds([])
          setPeekHostNodeId('')
          if (drawerOpen) onCloseDrawer()
        }
      }

      dragCleanupRef.current = finish
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', finish)
      window.addEventListener('pointercancel', finish)
      window.addEventListener('blur', finish)
    }

    // Apply layout preset + store 6.5s Undo snapshot
    const triggerArrangePreset = (modeId) => {
      setArrangeMenuOpen(false)
      const preset = LAYOUT_PRESETS.find((p) => p.id === modeId) || LAYOUT_PRESETS[0]
      const snapshot = allNodes
        .map((n) => {
          const r = positionsRef.current[n.nodeId] || layout.positions[n.nodeId]
          if (!r && (n.posX == null || n.posY == null)) return null
          return {
            nodeId: n.nodeId,
            posX: n.posX != null ? Number(n.posX) : Math.round(r.x),
            posY: n.posY != null ? Number(n.posY) : Math.round(r.y),
            posManual: Boolean(n.posManual),
          }
        })
        .filter(Boolean)

      if (undoTimerRef.current) clearTimeout(undoTimerRef.current)
      setUndoArrange({
        modeLabel: preset.label,
        prevLayoutMode: prefsRef.current.layoutMode,
        snapshot,
      })
      undoTimerRef.current = setTimeout(() => {
        undoTimerRef.current = null
        setUndoArrange(null)
      }, UNDO_ARRANGE_TTL_MS)

      updatePrefs({ layoutMode: preset.id })
      onAutoArrange(preset.id, measuredHeightsRef.current)
      if (typeof requestAnimationFrame === 'function') {
        if (arrangeRafRef.current) cancelAnimationFrame(arrangeRafRef.current)
        arrangeRafRef.current = requestAnimationFrame(() => {
          arrangeRafRef.current = 0
          fitVisibleNodes(true, null, { persist: false })
        })
      }
    }

    const handleUndoArrange = () => {
      if (!undoArrange || !undoArrange.snapshot || undoArrange.snapshot.length === 0) return
      if (undoTimerRef.current) {
        clearTimeout(undoTimerRef.current)
        undoTimerRef.current = null
      }
      const snap = undoArrange.snapshot
      const prevMode = undoArrange.prevLayoutMode || 'layered'
      setUndoArrange(null)
      updatePrefs({ layoutMode: prevMode })
      onMoveNodes(snap)
      if (typeof requestAnimationFrame === 'function') {
        if (arrangeRafRef.current) cancelAnimationFrame(arrangeRafRef.current)
        arrangeRafRef.current = requestAnimationFrame(() => {
          arrangeRafRef.current = 0
          fitVisibleNodes(true, null, { persist: false })
        })
      }
    }

    const applyCenterZoom = (factor) => {
      cancelCameraAnim()
      const vp = vpSizeRef.current
      const cur = cameraRef.current
      const nextZoom = clampNum(cur.zoom * factor, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM)
      commitCameraNow(computeZoomAroundPoint(cur, nextZoom, vp.w / 2, vp.h / 2), true)
    }

    // Minimap geometry & drag handler
    const minimapGeom = React.useMemo(() => {
      const bounds = computeBoundsOfNodes(positions)
      if (!bounds) return null
      const pad = 160
      const bx = bounds.minX - pad
      const by = bounds.minY - pad
      const bw = Math.max(400, bounds.width + pad * 2)
      const bh = Math.max(260, bounds.height + pad * 2)
      const scale = Math.min((MINIMAP_W - MINIMAP_PAD * 2) / bw, (MINIMAP_H - MINIMAP_PAD * 2) / bh)
      const offX = (MINIMAP_W - bw * scale) / 2 - bx * scale
      const offY = (MINIMAP_H - bh * scale) / 2 - by * scale
      return { scale, offX, offY }
    }, [positions])

    const startMinimapDrag = (event) => {
      if (!event || event.button !== 0 || !minimapGeom) return
      event.stopPropagation()
      cancelCameraAnim()
      const el = minimapElRef.current
      if (!el) return
      if (dragCleanupRef.current) dragCleanupRef.current()
      const releaseSelectGuard = acquireSelectGuard()
      if (shield && typeof shield.show === 'function') shield.show('grabbing')
      let latestCam = cameraRef.current
      let done = false

      const panToEvent = (ev) => {
        const mr = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, top: 0 }
        const mx = ev.clientX - mr.left
        const my = ev.clientY - mr.top
        const wx = (mx - minimapGeom.offX) / minimapGeom.scale
        const wy = (my - minimapGeom.offY) / minimapGeom.scale
        const cur = cameraRef.current
        const vp = vpSizeRef.current
        const bounds = computeBoundsOfNodes(positionsRef.current)
        latestCam = clampCameraPan(worldCenterToCam({ wx, wy, zoom: cur.zoom }, vp.w, vp.h), bounds, vp.w, vp.h)
        cameraRef.current = latestCam
        applyCameraDom(latestCam)
      }
      panToEvent(event)
      const onMove = (ev) => panToEvent(ev)
      const finish = () => {
        if (done) return
        done = true
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', finish)
        window.removeEventListener('pointercancel', finish)
        window.removeEventListener('blur', finish)
        releaseSelectGuard()
        if (shield && typeof shield.hide === 'function') shield.hide()
        if (dragCleanupRef.current === finish) dragCleanupRef.current = null
        commitCameraNow(latestCam, true, true)
      }
      dragCleanupRef.current = finish
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', finish)
      window.addEventListener('pointercancel', finish)
      window.addEventListener('blur', finish)
    }

    const lodMetrics = computeLodMetrics(camera.zoom)
    const gridMetrics = computeWorldGridMetrics(camera)

    // Render SVG + Cards + Edge Pills + HUD + Minimap + Right Drawer
    return h(
      'div',
      { className: 'fm-upstream-board-wrap' },
      h(
        'div',
        {
          ref: boardElRef,
          className:
            'fm-upstream-board' +
            (lodMode === 'overview' ? ' is-lod-overview' : '') +
            (toolMode === 'select' && !spacePanHeld ? ' is-select-mode' : ''),
          'data-upstream-board-canvas': '1',
          'data-lod-mode': lodMode,
          style: {
            backgroundSize: `${gridMetrics.screenStep}px ${gridMetrics.screenStep}px`,
            backgroundPosition: `${gridMetrics.bgX}px ${gridMetrics.bgY}px`,
          },
          onPointerDown: startCanvasPointerDown,
          onDoubleClick: (e) => {
            if (!e) return
            const tgt = e.target
            if (
              tgt &&
              typeof tgt.closest === 'function' &&
              tgt.closest(
                '.fm-upstream-card, .fm-upstream-hud, .fm-upstream-minimap, .fm-upstream-edge-pill, .fm-upstream-edge-hit, .fm-upstream-undo-toast, .fm-upstream-arrange-menu',
              )
            ) {
              return
            }
            fitVisibleNodes(true, null, { persist: true })
          },
          onMouseDown: (e) => {
            if (!e || e.button !== 0) return
            const tgt = e.target
            if (
              tgt &&
              typeof tgt.closest === 'function' &&
              tgt.closest(
                '.fm-upstream-card, .fm-upstream-canvas-tools, .fm-upstream-hud, .fm-upstream-minimap, .fm-upstream-edge-pill',
              )
            ) {
              return
            }
            if (typeof e.preventDefault === 'function') e.preventDefault()
          },
        },
        // Infinite signed-2D World Stage
        h(
          'div',
          {
            ref: stageElRef,
            className: 'fm-upstream-stage',
            style: {
              transform: `translate3d(${camera.x}px, ${camera.y}px, 0) scale(${camera.zoom})`,
              transformOrigin: '0 0',
              '--lod-fs-origin': `${lodMetrics.fsOrigin}px`,
              '--lod-fs-card': `${lodMetrics.fsCard}px`,
              '--lod-pill-scale': String(lodMetrics.pillScale),
            },
          },
          // Layer 1: Straight Taut Cords SVG (behind opaque cards)
          h(
            'svg',
            {
              className: 'fm-upstream-edges',
              width: 1,
              height: 1,
              'aria-hidden': 'true',
            },
            // Preserved board-scoped marker defs for multi-float uniqueness compatibility
            h(
              'defs',
              null,
              h(
                'marker',
                {
                  id: proveMarkerId,
                  viewBox: '0 0 10 10',
                  refX: 8,
                  refY: 5,
                  markerWidth: 6,
                  markerHeight: 6,
                  orient: 'auto-start-reverse',
                },
                h('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill: 'currentColor', className: 'fm-up-arrow-prove' }),
              ),
              h(
                'marker',
                {
                  id: conflictMarkerId,
                  viewBox: '0 0 10 10',
                  refX: 8,
                  refY: 5,
                  markerWidth: 6,
                  markerHeight: 6,
                  orient: 'auto-start-reverse',
                },
                h('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill: 'currentColor', className: 'fm-up-arrow-conflict' }),
              ),
            ),
            routedEdges.map((item) => {
              const { edge, d, isTrunk, arrowPoints } = item
              const meta = UPSTREAM_EDGE_META[edge.relation] || UPSTREAM_EDGE_META.context
              const fromNode = visibleNodes.find((n) => n.nodeId === edge.fromNodeId)
              const isKnownDim =
                prefs.knownMode === 'dim' && fromNode && fromNode.understood && !peekedSet.has(fromNode.nodeId)
              const isPeekEdge = peekedSet.has(edge.fromNodeId) || peekedSet.has(edge.toNodeId)
              const isHover = hoveredEdgeId === edge.edgeId
              const isRail = railEdgeId === edge.edgeId
              const isInChain = !focusChain || focusChain.edgeSet.has(edge.edgeId)
              const isActive = Boolean(focusChain && focusChain.edgeSet.has(edge.edgeId))
              const tierCls = edge.isBridge ? 'is-bridge' : isTrunk ? 'is-trunk' : 'is-twig'

              return h(
                'g',
                {
                  key: edge.edgeId,
                  className:
                    `fm-upstream-edge-group ${meta.cls}` +
                    (isHover ? ' is-hover' : '') +
                    (isRail ? ' is-rail' : '') +
                    (isActive ? ' is-active' : '') +
                    (!isInChain && !isHover && !isRail ? ' is-dimmed' : '') +
                    (isKnownDim && !isActive && !isHover ? ' is-known-dim' : '') +
                    (isPeekEdge ? ' is-peek' : ''),
                  'data-edge-relation': edge.relation,
                },
                h('path', {
                  className: 'fm-upstream-edge-hit',
                  d,
                  'data-edge-hit': edge.edgeId,
                  onPointerEnter: () => setHoveredEdgeId(edge.edgeId),
                  onPointerLeave: () => setHoveredEdgeId((prev) => (prev === edge.edgeId ? '' : prev)),
                  onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
                  onClick: (e) => handleEdgeHop(e, edge),
                }),
                h('path', {
                  className: `fm-upstream-edge-line ${tierCls} ${meta.cls}`,
                  d,
                }),
                arrowPoints
                  ? h('polygon', {
                      className: `fm-upstream-edge-arrow ${meta.cls}`,
                      points: arrowPoints,
                    })
                  : null,
              )
            }),
            // Subtle traveling visual-anchor light bead during rail-guided cord hop (imperative SVG attr updates — 0 rerenders!)
            railEdgeId
              ? h(
                  'g',
                  { className: 'fm-upstream-rail-bead' },
                  h('circle', {
                    ref: railBeadHaloRef,
                    className: 'fm-upstream-rail-bead-halo',
                    cx: railInitPosRef.current.x,
                    cy: railInitPosRef.current.y,
                    r: 9.5,
                  }),
                  h('circle', {
                    ref: railBeadCoreRef,
                    className: 'fm-upstream-rail-bead-core',
                    cx: railInitPosRef.current.x,
                    cy: railInitPosRef.current.y,
                    r: 4,
                  }),
                )
              : null,
          ),

          // Layer 2: Classic Opaque Evidence Cards (Uniform 290px upstream + 364px Origin; NO backdrop-filter — pitfalls.md #24)
          h(
            'div',
            { className: 'fm-upstream-cards' },
            visibleNodes.map((node) => {
              const rect = positions[node.nodeId] || {
                x: 0,
                y: 0,
                width: UPSTREAM_CARD_WIDTH,
                height: UPSTREAM_CARD_HEIGHT,
                depth: 1,
              }
              const depth = depthOf.has(node.nodeId) ? depthOf.get(node.nodeId) : Number(node.depth) || 1
              const tier = tierOfDepth(depth)
              const meta = UPSTREAM_KIND_META[node.kind] || UPSTREAM_KIND_META.concept
              const isOrigin = node.nodeId === originNodeId
              const isSelected = node.nodeId === selectedNodeId
              const isMultiSel = multiSelectedIds.includes(node.nodeId)
              const isDragging = Boolean(dragOverrides && dragOverrides[node.nodeId])
              const isPeek = peekedSet.has(node.nodeId)
              const isKnownDim = prefs.knownMode === 'dim' && Boolean(node.understood) && !isPeek && !isSelected
              const isEdgeEndHi = Boolean(
                hoveredEdgeObj &&
                (hoveredEdgeObj.fromNodeId === node.nodeId || hoveredEdgeObj.toNodeId === node.nodeId),
              )
              const isChainDim = Boolean(
                focusChain &&
                !focusChain.nodeSet.has(node.nodeId) &&
                !isPeek &&
                !isMultiSel &&
                !isEdgeEndHi &&
                !isDragging,
              )
              const tuckedRoots = tuckedByParent.get(node.nodeId)
              const tuckedCount = tuckedTotalByParent.get(node.nodeId) || 0
              const allTuckedKnown = Boolean(
                tuckedRoots &&
                tuckedRoots.size > 0 &&
                Array.from(tuckedRoots).every((rid) => {
                  const rn = allNodes.find((x) => x && x.nodeId === rid)
                  return Boolean(rn && rn.understood)
                }),
              )
              const collapsedCount = collapsedCounts.get(node.nodeId) || 0
              const hasUpstreamKids = (vis.childrenOf.get(node.nodeId) || []).length > 0
              const cardWidth = isOrigin ? UPSTREAM_ORIGIN_WIDTH : UPSTREAM_CARD_WIDTH
              const lockedH = measuredHeightsRef.current[node.nodeId] || rect.height || UPSTREAM_CARD_HEIGHT

              return h(
                'div',
                {
                  key: node.nodeId,
                  ref: (el) => {
                    if (el) cardElsRef.current[node.nodeId] = el
                    else delete cardElsRef.current[node.nodeId]
                  },
                  className:
                    `fm-upstream-card ${meta.cls}` +
                    (isOrigin ? ' is-origin' : '') +
                    (isSelected ? ' is-selected' : '') +
                    (isMultiSel ? ' is-multi-sel' : '') +
                    (isEdgeEndHi ? ' is-edge-end-hi' : '') +
                    (isDragging ? ' is-dragging' : '') +
                    (node.understood ? ' is-understood' : '') +
                    (isKnownDim ? ' is-known-dim' : '') +
                    (isChainDim ? ' is-chain-dim' : '') +
                    (isPeek ? ' is-peek' : ''),
                  'data-upstream-node-id': node.nodeId,
                  'data-upstream-node-kind': node.kind,
                  'data-upstream-depth-tier': String(tier),
                  style: {
                    left: `${rect.x}px`,
                    top: `${rect.y}px`,
                    width: `${cardWidth}px`,
                    '--card-h': `${lockedH}px`,
                  },
                  onPointerDown: (e) => startCardDrag(e, node, false),
                  onDoubleClick: (e) => {
                    if (e && e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return
                    if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                    onEnterFocus(node.nodeId)
                  },
                },

                // Hover micro-toolbar (known toggle / cascading hide or restore / branch drag / collapse)
                h(
                  'div',
                  {
                    className: 'fm-upstream-card-hover-ops',
                    onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
                  },
                  !isOrigin
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-upstream-micro-btn' + (node.understood ? ' is-on' : ''),
                          title: node.understood ? '取消已懂标记' : '标记为已懂',
                          onClick: (e) => {
                            if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                            handleToggleUnderstood(node.nodeId, !node.understood)
                          },
                        },
                        node.understood ? '✓ 已懂' : '✓ 懂了',
                      )
                    : null,
                  !isOrigin && !isPeek
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-upstream-micro-btn',
                          title: '隐藏此卡片及其上游线索（单击下游主卡可临时查看）',
                          onClick: (e) => {
                            if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                            hideSingleKnownNode(node.nodeId)
                          },
                        },
                        '隐藏',
                      )
                    : null,
                  isPeek && tuckedRootSet.has(node.nodeId)
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-upstream-micro-btn is-on',
                          title: '恢复此线索及其上游常驻画布',
                          onClick: (e) => {
                            if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                            unhideSingleKnownNode(node.nodeId)
                          },
                        },
                        '恢复常驻',
                      )
                    : null,
                  hasUpstreamKids
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-upstream-micro-btn is-drag-branch',
                          title: '拖动整条上游支流（也可按住 Shift 拖动卡片）',
                          onPointerDown: (e) => startCardDrag(e, node, true),
                        },
                        '拖支流',
                      )
                    : null,
                  hasUpstreamKids && !isOrigin
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-upstream-micro-btn',
                          title: node.collapsedBranch ? '展开上游支流' : '折叠上游支流',
                          onClick: (e) => {
                            if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                            onToggleCollapseBranch(node.nodeId, !node.collapsedBranch)
                          },
                        },
                        node.collapsedBranch ? '展开' : '折叠',
                      )
                    : null,
                ),

                // Classic Card Header: Native Emoji + Bold Title + Top-Right [✓ done] + [Semantic Pill Badge]
                // (In LOD Overview < 60%, seamlessly morphs via CSS flexbox to enlarged [Emoji + Badge] over [Title])
                h(
                  'div',
                  { className: 'fm-upstream-card-head' },
                  h('span', { className: 'fm-upstream-card-emoji', title: meta.label }, meta.icon),
                  h('span', { className: 'fm-upstream-card-title', title: node.label }, node.label),
                  h(
                    'span',
                    { className: 'fm-upstream-head-right' },
                    node.understood
                      ? h('span', { className: 'fm-upstream-card-done', title: '已标记为懂了' }, '✓')
                      : null,
                    h('span', { className: `fm-upstream-kind-pill ${meta.cls}` }, meta.label),
                  ),
                ),

                // Origin Dark-Inset Selection Quote Box (omitted if board has no originSelection)
                isOrigin && hasOriginSelection
                  ? h(
                      'div',
                      { className: 'fm-upstream-origin-quote' + (isCodeOrigin ? ' is-code' : '') },
                      h('div', { className: 'fm-upstream-origin-quote-text' }, originSelectionText),
                    )
                  : null,

                // Card Body Summary (Origin shows full summary150 up to 5 lines; upstream shows brief35 up to 2 lines)
                h(
                  'div',
                  { className: 'fm-upstream-card-brief' },
                  isOrigin ? node.summary150 || node.brief35 || '' : node.brief35 || node.summary150 || '',
                ),

                // Clean Bare Footer Line: Verified Coord OR Muted Kind Subtitle (Height Parity!)
                node.sourceVerified && node.sourcePath
                  ? h(
                      'div',
                      { className: 'fm-upstream-card-foot-line is-coord', title: node.sourcePath },
                      formatSourceCoord(node),
                    )
                  : !isOrigin && meta.subtag
                    ? h('div', { className: 'fm-upstream-card-foot-line is-subtag' }, meta.subtag)
                    : null,

                // Badges: tucked clues count (`✓ N 已知` / `◌ N 已隐藏`) & collapsed branch (`+N 线索`)
                tuckedCount > 0 || collapsedCount > 0
                  ? h(
                      'div',
                      { className: 'fm-upstream-card-badges' },
                      tuckedCount > 0
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className:
                                'fm-upstream-badge-pill is-known-count' +
                                (peekHostNodeId === node.nodeId ? ' is-open' : ''),
                              'data-known-count-pill': node.nodeId,
                              title:
                                peekHostNodeId === node.nodeId
                                  ? '点击收起已隐藏的线索'
                                  : '点击临时展开此处隐藏的线索及其上游',
                              onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
                              onClick: (e) => handleKnownPillClick(e, node.nodeId),
                            },
                            allTuckedKnown ? `✓ ${tuckedCount} 已知` : `◌ ${tuckedCount} 已隐藏`,
                          )
                        : null,
                      collapsedCount > 0
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'fm-upstream-badge-pill is-collapsed-count',
                              'data-collapsed-branch-pill': node.nodeId,
                              title: '点击展开被折叠的上游支流',
                              onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
                              onClick: (e) => {
                                if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                                const uncollapsedKids = collectUpstreamSubtree(
                                  node.nodeId,
                                  visRef.current.baseEdges,
                                  originNodeId,
                                )
                                onToggleCollapseBranch(node.nodeId, false)
                                focusNodeCamera(node.nodeId, { extraVisibleIds: uncollapsedKids })
                              },
                            },
                            `+${collapsedCount} 线索`,
                          )
                        : null,
                    )
                  : null,
              )
            }),
          ),

          // Layer 3: Clickable non-overlapping capsule edge labels (above cards)
          h(
            'div',
            { className: 'fm-upstream-labels' },
            routedEdges.map((item) => {
              const { edge, labelPos } = item
              if (!edge.label || !labelPos) return null
              const fromNode = visibleNodes.find((n) => n.nodeId === edge.fromNodeId)
              const isKnownDim =
                prefs.knownMode === 'dim' && fromNode && fromNode.understood && !peekedSet.has(fromNode.nodeId)
              const isHover = hoveredEdgeId === edge.edgeId
              const isRail = railEdgeId === edge.edgeId
              const isActive = Boolean(focusChain && focusChain.edgeSet.has(edge.edgeId))
              const isInChain = !focusChain || focusChain.edgeSet.has(edge.edgeId)
              return h(
                'button',
                {
                  key: `pill-${edge.edgeId}`,
                  type: 'button',
                  className:
                    'fm-upstream-edge-pill' +
                    (edge.relation === 'conflict' ? ' is-conflict' : '') +
                    (edge.isBridge ? ' is-bridge' : '') +
                    (isHover ? ' is-hover' : '') +
                    (isRail ? ' is-rail' : '') +
                    (isActive ? ' is-active' : !focusChain ? ' is-quiet' : '') +
                    (!isInChain && !isHover && !isRail ? ' is-dimmed' : '') +
                    (isKnownDim && !isActive && !isHover ? ' is-known-dim' : ''),
                  'data-edge-pill': edge.edgeId,
                  title: `沿线跳转：${edge.label}`,
                  style: { left: `${labelPos.x}px`, top: `${labelPos.y}px` },
                  onPointerEnter: () => setHoveredEdgeId(edge.edgeId),
                  onPointerLeave: () => setHoveredEdgeId((prev) => (prev === edge.edgeId ? '' : prev)),
                  onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
                  onClick: (e) => handleEdgeHop(e, edge),
                },
                edge.label,
              )
            }),
          ),

          // Layer 4: 6px Snap alignment guides during drag
          snapGuides.v.length > 0 || snapGuides.h.length > 0
            ? h(
                'svg',
                { className: 'fm-upstream-guides', width: 1, height: 1, 'aria-hidden': 'true' },
                snapGuides.v.map((x, idx) =>
                  h('line', {
                    key: `gv-${idx}`,
                    className: 'fm-upstream-guide-line',
                    x1: x,
                    y1: -4000,
                    x2: x,
                    y2: 4000,
                  }),
                ),
                snapGuides.h.map((y, idx) =>
                  h('line', {
                    key: `gh-${idx}`,
                    className: 'fm-upstream-guide-line',
                    x1: -4000,
                    y1: y,
                    x2: 4000,
                    y2: y,
                  }),
                ),
              )
            : null,
        ),

        // Marquee selection box (screen coordinates)
        marqueeBox
          ? h('div', {
              className: 'fm-upstream-marquee',
              style: {
                left: `${marqueeBox.x1}px`,
                top: `${marqueeBox.y1}px`,
                width: `${marqueeBox.x2 - marqueeBox.x1}px`,
                height: `${marqueeBox.y2 - marqueeBox.y1}px`,
              },
            })
          : null,

        // Drag branch / batch floating status badge
        dragBadgeText ? h('div', { className: 'fm-upstream-drag-pill' }, dragBadgeText) : null,

        // 1-click Undo Arrange toast (6.5s)
        undoArrange
          ? h(
              'div',
              {
                className: 'fm-upstream-undo-toast',
                onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
              },
              h('span', null, `已按「${undoArrange.modeLabel}」整理排布`),
              h(
                'button',
                { type: 'button', className: 'fm-upstream-undo-link', onClick: handleUndoArrange },
                '撤销整理',
              ),
            )
          : null,

        // Bottom-left Floating Canvas HUD
        h(
          'div',
          {
            className: 'fm-upstream-hud fm-upstream-canvas-tools',
            'data-upstream-hud': '1',
            onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
          },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-upstream-hud-btn' + (toolMode === 'pan' ? ' active' : ''),
              title: '抓手平移模式',
              onClick: () => setToolMode('pan'),
            },
            handPanSvg(h, { size: 12 }),
            '抓手',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-upstream-hud-btn' + (toolMode === 'select' ? ' active' : ''),
              title: '框选多张卡片批量移动（也可按住 Shift 框选）',
              onClick: () => setToolMode('select'),
            },
            marqueeSelectSvg(h, { size: 12 }),
            '框选',
          ),
          h('span', { className: 'fm-upstream-hud-sep' }),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-upstream-hud-btn',
              title: '缩小 (-)',
              onClick: () => applyCenterZoom(1 / 1.18),
            },
            '−',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-upstream-zoom-val',
              title: '点击重置为 100% (1)',
              onClick: () => {
                cancelCameraAnim()
                const vp = vpSizeRef.current
                commitCameraNow(computeZoomAroundPoint(cameraRef.current, 1, vp.w / 2, vp.h / 2), true, true)
              },
            },
            `${Math.round(camera.zoom * 100)}%`,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-upstream-hud-btn',
              title: '放大 (+)',
              onClick: () => applyCenterZoom(1.18),
            },
            '+',
          ),
          lodMode === 'overview' ? h('span', { className: 'fm-upstream-lod-chip' }, '大标题态') : null,
          h('span', { className: 'fm-upstream-hud-sep' }),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-upstream-hud-btn',
              title: '适配全图并居中 (F / 0)',
              onClick: () => fitVisibleNodes(true, null, { persist: true }),
            },
            fitViewSvg(h, { size: 12 }),
            '适配',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-upstream-hud-btn',
              title: '回到原点居中 (H)',
              onClick: () => focusOrigin(true, { persist: true }),
            },
            originStarSvg(h, { size: 11 }),
            '原点',
          ),
          h('span', { className: 'fm-upstream-hud-sep' }),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-upstream-hud-btn' + (prefs.knownMode !== 'show' ? ' active' : ''),
              title: '切换已知线索显示策略：淡化 / 隐藏 / 显示',
              onClick: () => {
                const idx = KNOWN_MODE_CYCLE.indexOf(prefs.knownMode)
                updatePrefs({ knownMode: KNOWN_MODE_CYCLE[(idx + 1) % KNOWN_MODE_CYCLE.length] })
              },
            },
            KNOWN_MODE_LABEL[prefs.knownMode] || '已知: 淡化',
          ),
          h(
            'div',
            { className: 'fm-upstream-arrange-wrap' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-upstream-hud-btn' + (arrangeMenuOpen ? ' active' : ''),
                title: '按版式一键整理证据墙（支持撤销）',
                onClick: () => setArrangeMenuOpen((v) => !v),
              },
              gridViewSvg(h, { size: 12 }),
              '整理 ▾',
            ),
            arrangeMenuOpen
              ? h(
                  'div',
                  { className: 'fm-upstream-arrange-menu', 'data-upstream-arrange-menu': '1' },
                  LAYOUT_PRESETS.map((preset) =>
                    h(
                      'button',
                      {
                        key: preset.id,
                        type: 'button',
                        className: 'fm-upstream-arrange-item' + (prefs.layoutMode === preset.id ? ' active' : ''),
                        onClick: () => triggerArrangePreset(preset.id),
                      },
                      h('span', null, preset.label),
                      h('span', { className: 'fm-upstream-arrange-tag' }, preset.tag),
                    ),
                  ),
                )
              : null,
          ),
        ),

        // Bottom-right Interactive Minimap
        prefs.minimapCollapsed
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-upstream-minimap is-collapsed',
                'data-upstream-minimap': '1',
                title: '展开证据墙小地图',
                onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
                onClick: () => updatePrefs({ minimapCollapsed: false }),
              },
              minimapSvg(h, { size: 12 }),
              '地图',
            )
          : h(
              'div',
              {
                ref: minimapElRef,
                className: 'fm-upstream-minimap',
                'data-upstream-minimap': '1',
                title: '点击或拖拽小地图快速平移视野',
                onPointerDown: startMinimapDrag,
              },
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-upstream-minimap-close',
                  title: '收起小地图',
                  onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
                  onClick: (e) => {
                    if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                    updatePrefs({ minimapCollapsed: true })
                  },
                },
                '×',
              ),
              minimapGeom
                ? (() => {
                    const { scale, offX, offY } = minimapGeom
                    const vx = (-camera.x / camera.zoom) * scale + offX
                    const vy = (-camera.y / camera.zoom) * scale + offY
                    const vw = (vpSize.w / camera.zoom) * scale
                    const vh = (vpSize.h / camera.zoom) * scale
                    return h(
                      'svg',
                      { width: MINIMAP_W, height: MINIMAP_H, viewBox: `0 0 ${MINIMAP_W} ${MINIMAP_H}` },
                      routedEdges.map((item) =>
                        h('line', {
                          key: `mm-e-${item.edge.edgeId}`,
                          x1: item.p1.x * scale + offX,
                          y1: item.p1.y * scale + offY,
                          x2: item.p2.x * scale + offX,
                          y2: item.p2.y * scale + offY,
                          stroke: 'var(--up-cord-context)',
                          strokeWidth: 0.7,
                          opacity: 0.55,
                        }),
                      ),
                      visibleNodes.map((n) => {
                        const r = positions[n.nodeId]
                        if (!r) return null
                        const meta = UPSTREAM_KIND_META[n.kind] || UPSTREAM_KIND_META.concept
                        const isSel = n.nodeId === selectedNodeId
                        return h('rect', {
                          key: `mm-n-${n.nodeId}`,
                          x: r.x * scale + offX,
                          y: r.y * scale + offY,
                          width: Math.max(4, r.width * scale),
                          height: Math.max(3, r.height * scale),
                          rx: 1.5,
                          fill: meta.colorVar,
                          opacity: isSel ? 1 : 0.78,
                        })
                      }),
                      h('rect', {
                        x: vx,
                        y: vy,
                        width: Math.max(8, vw),
                        height: Math.max(6, vh),
                        rx: 2,
                        fill: 'var(--up-minimap-vp-fill)',
                        stroke: 'var(--up-minimap-vp-stroke)',
                        strokeWidth: 1.25,
                      }),
                    )
                  })()
                : null,
            ),
      ),

      // Right 280px Detail Drawer (preserves prose selectability & verified source jump)
      drawerPres.mounted && drawerPres.value
        ? (() => {
            const drawerNode = allNodes.find((n) => n && n.nodeId === drawerPres.value.nodeId) || drawerPres.value
            const meta = UPSTREAM_KIND_META[drawerNode.kind] || UPSTREAM_KIND_META.concept
            const isOrigin = drawerNode.nodeId === originNodeId
            const tuckedForDrawer = tuckedByParent.get(drawerNode.nodeId)
            const tuckedTotalForDrawer = tuckedTotalByParent.get(drawerNode.nodeId) || 0
            const tuckedNodes = tuckedForDrawer
              ? Array.from(tuckedForDrawer)
                  .map((id) => allNodes.find((n) => n && n.nodeId === id))
                  .filter(Boolean)
              : []
            const isDrawerTuckedRoot = tuckedRootSet.has(drawerNode.nodeId)
            const isDrawerCascadedChild = vis.tuckedKnownSet.has(drawerNode.nodeId) && !isDrawerTuckedRoot
            const upSubCount = isOrigin
              ? 0
              : collectUpstreamSubtree(drawerNode.nodeId, vis.baseEdges, originNodeId).size
            const hideBtnLabel = isDrawerTuckedRoot
              ? '恢复常驻'
              : upSubCount > 0
                ? `隐藏此支流 (含${upSubCount}张上游)`
                : '隐藏此线索'
            const hasKids = (vis.childrenOf.get(drawerNode.nodeId) || []).length > 0
            const drawerQuote = drawerNode.sourceQuote || (isOrigin ? originSelectionText : '')

            return h(
              'aside',
              {
                className: 'fm-upstream-drawer' + (drawerPres.closing ? ' is-closing' : ''),
                'data-upstream-drawer': '1',
                onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
              },
              h(
                'div',
                { className: 'fm-upstream-drawer-head' },
                h('span', { className: `fm-upstream-kind-pill ${meta.cls}` }, `${meta.icon} ${meta.label}`),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-upstream-drawer-close',
                    title: '收起详情抽屉',
                    onClick: onCloseDrawer,
                  },
                  '×',
                ),
              ),
              h('div', { className: 'fm-upstream-drawer-title' }, drawerNode.label),
              h(
                'div',
                { className: 'fm-upstream-drawer-summary' },
                drawerNode.summary150 || drawerNode.brief35 || '暂无详细说明',
              ),
              drawerNode.sourceVerified && drawerNode.sourcePath
                ? h(
                    'div',
                    { className: 'fm-upstream-source-card', 'data-upstream-verified-source': '1' },
                    h('div', { className: 'fm-upstream-source-coord' }, formatSourceCoord(drawerNode)),
                    drawerQuote ? h('pre', { className: 'fm-upstream-source-quote' }, drawerQuote) : null,
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-upstream-jump-btn',
                        'data-upstream-jump-btn': '1',
                        onClick: () => onJumpToSource(drawerNode),
                      },
                      '↗ 直达原文',
                    ),
                  )
                : null,

              // Hidden clues attached to this parent node (with cascading subtree count & 1-click Restore)
              tuckedNodes.length > 0
                ? h(
                    'div',
                    { className: 'fm-upstream-drawer-hidden-box' },
                    h(
                      'div',
                      { className: 'fm-upstream-drawer-hidden-head' },
                      `已隐藏的线索（共 ${tuckedTotalForDrawer || tuckedNodes.length} 张）`,
                    ),
                    h(
                      'div',
                      { className: 'fm-upstream-drawer-hidden-list' },
                      tuckedNodes.map((tn) => {
                        const subCnt = collectUpstreamSubtree(tn.nodeId, vis.baseEdges, originNodeId).size
                        return h(
                          'div',
                          { key: tn.nodeId, className: 'fm-upstream-drawer-hidden-row' },
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'fm-upstream-drawer-hidden-name',
                              title: '查看此隐藏线索详情',
                              onClick: () => {
                                setPeekHostNodeId(drawerNode.nodeId)
                                onSelectNode(tn.nodeId)
                              },
                            },
                            `${tn.understood ? '✓' : '◌'} ${tn.label}${subCnt > 0 ? ` (+${subCnt}上游)` : ''}`,
                          ),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'fm-upstream-drawer-unhide-btn',
                              onClick: () => unhideSingleKnownNode(tn.nodeId),
                            },
                            '恢复常驻',
                          ),
                        )
                      }),
                    ),
                  )
                : null,

              h(
                'div',
                { className: 'fm-upstream-drawer-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-upstream-act-btn is-primary',
                    disabled: busy,
                    onClick: () => onExpandNode(drawerNode.nodeId, ''),
                  },
                  '↖ 继续向上溯流',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-upstream-act-btn' + (drawerNode.understood ? ' is-done' : ''),
                    onClick: () => handleToggleUnderstood(drawerNode.nodeId, !drawerNode.understood),
                  },
                  drawerNode.understood ? '✓ 已懂' : '✓ 我懂了',
                ),
                !isOrigin && !isDrawerCascadedChild
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-upstream-act-btn',
                        onClick: () =>
                          isDrawerTuckedRoot
                            ? unhideSingleKnownNode(drawerNode.nodeId)
                            : hideSingleKnownNode(drawerNode.nodeId),
                      },
                      hideBtnLabel,
                    )
                  : null,
                hasKids && !isOrigin
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-upstream-act-btn',
                        onClick: () => onToggleCollapseBranch(drawerNode.nodeId, !drawerNode.collapsedBranch),
                      },
                      drawerNode.collapsedBranch ? '展开上游支流' : '折叠上游支流',
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-upstream-act-btn',
                    onClick: () => onEnterFocus(drawerNode.nodeId),
                  },
                  focusCardSvg(h, { size: 12 }),
                  '单卡精读',
                ),
                !isOrigin
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-upstream-act-btn is-danger',
                        disabled: busy,
                        onClick: () => onDeleteNode(drawerNode.nodeId),
                      },
                      '删除',
                    )
                  : null,
              ),
              h(
                'form',
                {
                  className: 'fm-upstream-followup-form',
                  onSubmit: (event) => {
                    if (event && typeof event.preventDefault === 'function') event.preventDefault()
                    const q = String(followUpDraft || '').trim()
                    if (!q || busy) return
                    setFollowUpDraft('')
                    onExpandNode(drawerNode.nodeId, q)
                  },
                },
                h('input', {
                  type: 'text',
                  className: 'fm-upstream-followup-input',
                  disabled: busy,
                  placeholder: '追问此节点（回车继续溯流）…',
                  value: followUpDraft,
                  onChange: (e) => setFollowUpDraft(e && e.target ? e.target.value : ''),
                }),
                h(
                  'button',
                  {
                    type: 'submit',
                    className: 'fm-upstream-act-btn is-primary',
                    disabled: busy || !followUpDraft.trim(),
                  },
                  '追问',
                ),
              ),
            )
          })()
        : null,
    )
  }

  return { UpstreamBoardCanvas }
}

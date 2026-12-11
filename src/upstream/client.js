/**
 * Client-side controller & RPC bridge for Mainline B1 Upstream Evidence Board.
 *
 * Manages local non-modal floating boards, live 1-line recon polling, origin-window
 * jump-to-source preview linking, diagnostics modal state, and atomic resetAll.
 * Never mutates `state.panelState`.
 *
 * Zero module-level mutable state.
 */
import { formatBytesShort } from './format.js'

const UPSTREAM_PREFS_PREFIX = 'dsh.upstream.prefs.v1.'

function resolvePrefsStore(storage) {
  if (storage !== undefined) return storage
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null
  } catch {
    return null
  }
}

function readBoardPrefs(boardId, storage) {
  const s = resolvePrefsStore(storage)
  if (!s || !boardId) return null
  try {
    const raw = s.getItem(`${UPSTREAM_PREFS_PREFIX}${boardId}`)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writeBoardPrefs(boardId, patchObj, storage) {
  const s = resolvePrefsStore(storage)
  if (!s || !boardId) return
  try {
    const cur = readBoardPrefs(boardId, s) || {}
    s.setItem(`${UPSTREAM_PREFS_PREFIX}${boardId}`, JSON.stringify(Object.assign({}, cur, patchObj || {})))
  } catch {
    /* ignore quota/private mode */
  }
}

function clearBoardPrefsById(boardId, storage) {
  const s = resolvePrefsStore(storage)
  if (!s || !boardId) return
  try {
    s.removeItem(`${UPSTREAM_PREFS_PREFIX}${boardId}`)
  } catch {
    /* ignore */
  }
}

function clearBoardPrefsAll(storage) {
  const s = resolvePrefsStore(storage)
  if (!s) return
  try {
    const rm = []
    for (let i = 0; i < s.length; i += 1) {
      const k = s.key(i)
      if (typeof k === 'string' && k.startsWith(UPSTREAM_PREFS_PREFIX)) rm.push(k)
    }
    for (const k of rm) s.removeItem(k)
  } catch {
    /* ignore */
  }
}

export const UPSTREAM_Z_BASE = 9650
export const UPSTREAM_Z_MAX = 9659
const DEFAULT_FLOAT_WIDTH = 780
const DEFAULT_FLOAT_HEIGHT = 540
const DEFAULT_POLL_MS = 450

function defaultFloatBounds(existingCount) {
  const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 720
  const width = Math.min(DEFAULT_FLOAT_WIDTH, Math.max(520, vw - 48))
  const height = Math.min(DEFAULT_FLOAT_HEIGHT, Math.max(380, vh - 80))
  const offset = (existingCount % 4) * 26
  const x = Math.max(16, Math.min(vw - width - 16, Math.round((vw - width) / 2) + offset))
  const y = Math.max(44, Math.min(vh - height - 20, Math.round((vh - height) / 2) + offset))
  return { x, y, width, height, maximized: false }
}

function normalizeZIndices(floats, focusedBoardId) {
  const list = Array.isArray(floats) ? floats.slice() : []
  if (list.length === 0) return list
  const ordered = list
    .map((f, idx) => ({ f, idx, z: Number(f.zIndex) || UPSTREAM_Z_BASE + idx }))
    .sort((a, b) => {
      if (focusedBoardId && a.f.boardId === focusedBoardId) return 1
      if (focusedBoardId && b.f.boardId === focusedBoardId) return -1
      return a.z - b.z || a.idx - b.idx
    })
  const zMap = new Map()
  ordered.forEach((item, idx) => {
    zMap.set(item.f.boardId, Math.min(UPSTREAM_Z_MAX, UPSTREAM_Z_BASE + idx))
  })
  return list.map((f) => Object.assign({}, f, { zIndex: zMap.get(f.boardId) || UPSTREAM_Z_BASE }))
}

export function createUpstreamClient(deps = {}) {
  const rpc = deps.rpc
  const getState = deps.getState
  const patch = deps.patch
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}
  const onJumpInWindow = typeof deps.onJumpInWindow === 'function' ? deps.onJumpInWindow : null
  const onOpenWindowForSource = typeof deps.onOpenWindowForSource === 'function' ? deps.onOpenWindowForSource : null
  const pollIntervalMs = Math.max(120, Math.round(Number(deps.pollIntervalMs) || DEFAULT_POLL_MS))
  const storage = deps.storage !== undefined ? deps.storage : undefined
  const loadLayout = typeof deps.loadLayout === 'function' ? deps.loadLayout : null
  let cachedLayout = deps.layout && typeof deps.layout.computeBoardLayout === 'function' ? deps.layout : null

  async function ensureLayout() {
    if (cachedLayout) return cachedLayout
    if (!loadLayout) return null
    try {
      const mod = await loadLayout()
      if (mod && typeof mod.computeBoardLayout === 'function') {
        cachedLayout = mod
        return cachedLayout
      }
    } catch {
      /* ignore chunk load failure; canvas falls back to on-render layout */
    }
    return null
  }

  const pollTimers = new Map()
  let disposed = false
  let tempSeq = 0
  let expandNonce = 0

  function hasFiniteCoord(node) {
    return (
      node &&
      node.posX != null &&
      node.posY != null &&
      Number.isFinite(Number(node.posX)) &&
      Number.isFinite(Number(node.posY))
    )
  }

  async function resolveInitialOrIncrementalLayout(
    nodes,
    edges,
    originNodeId,
    parentNodeId,
    mode = 'layered',
    hasOriginSelection = false,
  ) {
    const list = Array.isArray(nodes) ? nodes : []
    const edgeList = Array.isArray(edges) ? edges : []
    if (list.length === 0) return { nodes: list, updates: [] }

    const missingIds = list.filter((n) => n && !hasFiniteCoord(n)).map((n) => n.nodeId)
    if (missingIds.length === 0) return { nodes: list, updates: [] }

    const lay = await ensureLayout()
    if (!lay) return { nodes: list, updates: [] }

    const existingNodes = list.filter((n) => hasFiniteCoord(n))
    if (existingNodes.length === 0) {
      const arranged = lay.computeBoardLayout(list, edgeList, {
        originNodeId,
        mode,
        forceAuto: true,
        hasOriginSelection,
      })
      const updates = []
      const nextNodes = list.map((n) => {
        const r = arranged.positions[n.nodeId]
        if (!r) return n
        updates.push({ nodeId: n.nodeId, posX: r.x, posY: r.y, posManual: false })
        return Object.assign({}, n, { posX: r.x, posY: r.y, posManual: false })
      })
      return { nodes: nextNodes, updates }
    }

    const { depthOf, parentOf } = lay.buildUpstreamSpanningTree(list, edgeList, originNodeId)
    const existingPositions = {}
    for (const n of existingNodes) {
      const d = depthOf.has(n.nodeId) ? depthOf.get(n.nodeId) : Number(n.depth) || 1
      const sz = lay.estimateCardSize(n, d, { hasOriginSelection })
      existingPositions[n.nodeId] = {
        x: Number(n.posX),
        y: Number(n.posY),
        width: sz.width,
        height: sz.height,
        depth: d,
        manual: Boolean(n.posManual),
      }
    }
    const byParent = new Map()
    for (const id of missingIds) {
      const pId = parentOf.get(id)
      const targetParent = pId && existingPositions[pId] ? pId : parentNodeId || originNodeId
      if (!byParent.has(targetParent)) byParent.set(targetParent, [])
      byParent.get(targetParent).push(id)
    }
    let merged = existingPositions
    for (const [pId, ids] of byParent.entries()) {
      merged = lay.placeNewNodesIncrementally(list, edgeList, merged, ids, pId, {
        originNodeId,
        mode,
        hasOriginSelection,
      })
    }
    const missingSet = new Set(missingIds)
    const updates = []
    const nextNodes = list.map((n) => {
      if (!missingSet.has(n.nodeId)) return n
      const r = merged[n.nodeId]
      if (!r) return n
      updates.push({ nodeId: n.nodeId, posX: r.x, posY: r.y, posManual: false })
      return Object.assign({}, n, { posX: r.x, posY: r.y, posManual: false })
    })
    return { nodes: nextNodes, updates }
  }

  function isEnabled() {
    const st = getState()
    return Boolean(st && st.info && st.info.upstream === true)
  }

  function currentFloats() {
    const st = getState()
    return st && Array.isArray(st.upstreamFloats) ? st.upstreamFloats : []
  }

  function patchFloat(boardId, updater) {
    const prev = currentFloats()
    let changed = false
    const next = prev.map((fl) => {
      if (!fl || fl.boardId !== boardId) return fl
      changed = true
      const patchObj = typeof updater === 'function' ? updater(fl) : updater
      return Object.assign({}, fl, patchObj)
    })
    if (changed) patch({ upstreamFloats: next })
  }

  function stopPolling(boardId) {
    const timer = pollTimers.get(boardId)
    if (timer) {
      clearInterval(timer)
      pollTimers.delete(boardId)
    }
  }

  function startPolling(boardId, initialStage = '正在只读侦察上下文…') {
    stopPolling(boardId)
    patchFloat(boardId, { busy: true, stageText: initialStage, error: '' })
    const timer = setInterval(() => {
      if (disposed) {
        stopPolling(boardId)
        return
      }
      rpc('upstreamBoardStatus', { boardId })
        .then((res) => {
          if (disposed || !res || res.ok === false) return
          if (res.running && res.stageText) {
            patchFloat(boardId, { stageText: res.stageText })
          }
        })
        .catch(() => {})
    }, pollIntervalMs)
    pollTimers.set(boardId, timer)
  }

  function focusFloat(boardId) {
    const prev = currentFloats()
    if (!prev.some((f) => f && f.boardId === boardId)) return
    patch({ upstreamFloats: normalizeZIndices(prev, boardId) })
  }

  function updateFloatBounds(boardId, boundsPatch) {
    patchFloat(boardId, (fl) => ({
      bounds: Object.assign({}, fl.bounds || defaultFloatBounds(0), boundsPatch || {}),
    }))
  }

  async function listBoards(originFilePath = '') {
    if (!isEnabled()) return []
    try {
      const res = await rpc('upstreamBoardList', { originFilePath: String(originFilePath || '') })
      return res && res.ok && Array.isArray(res.items) ? res.items : []
    } catch {
      return []
    }
  }

  async function openBoard(boardId, options = {}) {
    if (!isEnabled() || !boardId) return null
    const existing = currentFloats().find((f) => f && f.boardId === boardId)
    if (existing) {
      focusFloat(boardId)
      return existing
    }
    const res = await rpc('upstreamBoardGet', { boardId })
    if (!res || !res.ok || !res.board) {
      setTip((res && res.error) || '打开历史证据墙失败')
      return null
    }
    const prev = currentFloats()
    let loadedBoard = res.board
    const originNodeId = loadedBoard.originNodeId || 'origin'
    let loadedNodes = Array.isArray(res.nodes) ? res.nodes : []
    const loadedEdges = Array.isArray(res.edges) ? res.edges : []
    const existingPrefs = readBoardPrefs(loadedBoard.boardId, storage)
    const hasAnyManual = loadedNodes.some((n) => n && n.posManual)

    if (!existingPrefs && loadedNodes.length > 1 && !hasAnyManual) {
      const lay = await ensureLayout()
      if (lay) {
        // One-time migration for legacy B1 all-auto boards into clean anti-overlap Left -> Right layered space.
        const hasOriginSelection = Boolean(loadedBoard.originSelection && String(loadedBoard.originSelection).trim())
        const arranged = lay.computeBoardLayout(loadedNodes, loadedEdges, {
          originNodeId,
          mode: 'layered',
          forceAuto: true,
          hasOriginSelection,
        })
        const updates = []
        loadedNodes = loadedNodes.map((n) => {
          const r = arranged.positions[n.nodeId]
          if (!r) return n
          updates.push({ nodeId: n.nodeId, posX: r.x, posY: r.y, posManual: false })
          return Object.assign({}, n, { posX: r.x, posY: r.y, posManual: false })
        })
        const resetVp = { x: 0, y: 0, zoom: 1 }
        loadedBoard = Object.assign({}, loadedBoard, { viewport: resetVp })
        writeBoardPrefs(loadedBoard.boardId, { layoutMode: 'layered', migratedRadial: true }, storage)
        if (updates.length > 0) {
          rpc('upstreamBoardUpdate', {
            boardId: loadedBoard.boardId,
            op: 'updatePositions',
            positions: updates,
          }).catch(() => {})
        }
        rpc('upstreamBoardUpdate', {
          boardId: loadedBoard.boardId,
          op: 'patch',
          viewport: resetVp,
        }).catch(() => {})
      }
    } else if (loadedNodes.some((n) => n && !hasFiniteCoord(n))) {
      const mode = (existingPrefs && existingPrefs.layoutMode) || 'layered'
      const hasOriginSelection = Boolean(loadedBoard.originSelection && String(loadedBoard.originSelection).trim())
      const placed = await resolveInitialOrIncrementalLayout(
        loadedNodes,
        loadedEdges,
        originNodeId,
        originNodeId,
        mode,
        hasOriginSelection,
      )
      loadedNodes = placed.nodes
      if (placed.updates.length > 0) {
        rpc('upstreamBoardUpdate', {
          boardId: loadedBoard.boardId,
          op: 'updatePositions',
          positions: placed.updates,
        }).catch(() => {})
      }
    }

    const fl = {
      boardId: loadedBoard.boardId,
      originWindowId: String(options.originWindowId || ''),
      board: loadedBoard,
      nodes: loadedNodes,
      edges: loadedEdges,
      selectedNodeId: originNodeId,
      focusNodeId: originNodeId,
      drawerOpen: false,
      lastExpandMeta: null,
      busy: false,
      stageText: '',
      error: '',
      bounds: defaultFloatBounds(prev.length),
      zIndex: UPSTREAM_Z_BASE + prev.length,
    }
    patch({ upstreamFloats: normalizeZIndices(prev.concat([fl]), fl.boardId) })
    return fl
  }

  async function startBoard(anchor = {}) {
    if (!isEnabled()) return null
    tempSeq += 1
    const boardId = String(anchor.boardId || '').trim() || `ub_${Date.now().toString(36)}_${tempSeq}`
    const prev = currentFloats()
    const placeholderBoard = {
      boardId,
      title: anchor.originFileName ? `${anchor.originFileName} 溯流` : '正在溯流…',
      workspaceRoot: String(anchor.workspaceRoot || ''),
      originFilePath: String(anchor.originFilePath || ''),
      originFileName: String(anchor.originFileName || '选区文本'),
      originLineStart: anchor.originLineStart ?? null,
      originLineEnd: anchor.originLineEnd ?? null,
      originSurface: String(anchor.originSurface || 'preview'),
      originSelection: String(anchor.selectedText || ''),
      originPrompt: String(anchor.originPrompt || ''),
      originNodeId: 'origin',
      synthesisText: '',
      extraFiles: Array.isArray(anchor.extraFiles) ? anchor.extraFiles.slice() : [],
      auditEnabled: Boolean(anchor.auditEnabled),
      modelSpec: String(anchor.modelSpec || ''),
      viewMode: 'board',
      viewport: { x: 0, y: 0, zoom: 1 },
    }
    const placeholder = {
      boardId,
      originWindowId: String(anchor.originWindowId || ''),
      board: placeholderBoard,
      nodes: [
        {
          nodeId: 'origin',
          label: placeholderBoard.originFileName.slice(0, 16),
          kind: 'origin',
          brief35: String(anchor.selectedText || '正在只读侦察…').slice(0, 35),
          summary150: String(anchor.selectedText || '').slice(0, 150),
          sourcePath: placeholderBoard.originFilePath,
          sourceLineStart: placeholderBoard.originLineStart,
          sourceLineEnd: placeholderBoard.originLineEnd,
          sourceVerified: Boolean(placeholderBoard.originFilePath),
          depth: 0,
        },
      ],
      edges: [],
      selectedNodeId: 'origin',
      focusNodeId: 'origin',
      drawerOpen: false,
      busy: true,
      stageText: '正在启动只读溯源侦察…',
      error: '',
      bounds: defaultFloatBounds(prev.length),
      zIndex: UPSTREAM_Z_BASE + prev.length,
    }
    patch({
      upstreamSelectionBar: null,
      upstreamFloats: normalizeZIndices(prev.concat([placeholder]), boardId),
    })

    startPolling(boardId, '正在只读侦察上下文…')
    try {
      const res = await rpc('upstreamBoardStart', {
        boardId,
        workspaceRoot: placeholderBoard.workspaceRoot,
        originFilePath: placeholderBoard.originFilePath,
        originFileName: placeholderBoard.originFileName,
        originLineStart: placeholderBoard.originLineStart,
        originLineEnd: placeholderBoard.originLineEnd,
        originSurface: placeholderBoard.originSurface,
        selectedText: placeholderBoard.originSelection,
        contextBefore: String(anchor.contextBefore || ''),
        contextAfter: String(anchor.contextAfter || ''),
        originPrompt: placeholderBoard.originPrompt,
        extraFiles: placeholderBoard.extraFiles,
        auditEnabled: placeholderBoard.auditEnabled,
        modelSpec: placeholderBoard.modelSpec,
      })
      stopPolling(boardId)
      if (!res || !res.ok) {
        patchFloat(boardId, {
          busy: false,
          stageText: '',
          error: (res && res.error) || '溯流侦察失败',
        })
        return res
      }
      const resolvedBoardId = (res.board && res.board.boardId) || boardId
      const originNodeId = (res.board && res.board.originNodeId) || 'origin'
      const rawNodes = Array.isArray(res.nodes) ? res.nodes : []
      const rawEdges = Array.isArray(res.edges) ? res.edges : []
      const hasOriginSelection = Boolean(res.board && res.board.originSelection && String(res.board.originSelection).trim())
      const placed = await resolveInitialOrIncrementalLayout(
        rawNodes,
        rawEdges,
        originNodeId,
        originNodeId,
        'layered',
        hasOriginSelection,
      )
      writeBoardPrefs(resolvedBoardId, { layoutMode: 'layered', migratedRadial: true }, storage)
      if (placed.updates.length > 0) {
        rpc('upstreamBoardUpdate', {
          boardId: resolvedBoardId,
          op: 'updatePositions',
          positions: placed.updates,
        }).catch(() => {})
      }
      patchFloat(boardId, {
        boardId: resolvedBoardId,
        board: res.board,
        nodes: placed.nodes,
        edges: rawEdges,
        lastExpandMeta: null,
        busy: false,
        stageText: '',
        error: '',
      })
      return res
    } catch (error) {
      stopPolling(boardId)
      patchFloat(boardId, {
        busy: false,
        stageText: '',
        error: String((error && error.message) || error || '溯流侦察异常'),
      })
      return { ok: false, error: String((error && error.message) || error) }
    }
  }

  async function expandNode(boardId, targetNodeId, userQuestion = '') {
    if (!isEnabled() || !boardId || !targetNodeId) return null
    const fl = currentFloats().find((f) => f && f.boardId === boardId)
    if (!fl || fl.busy) return null
    const prevNodeIds = new Set((fl.nodes || []).map((n) => n && n.nodeId).filter(Boolean))
    startPolling(boardId, '正在继续向上溯流…')
    try {
      const res = await rpc('upstreamBoardExpand', {
        boardId,
        targetNodeId,
        userQuestion: String(userQuestion || ''),
        auditEnabled: Boolean(fl.board && fl.board.auditEnabled),
        modelSpec: (fl.board && fl.board.modelSpec) || '',
      })
      stopPolling(boardId)
      if (!res || !res.ok) {
        patchFloat(boardId, { busy: false, stageText: '', error: (res && res.error) || '继续溯流失败' })
        return res
      }
      const resolvedBoardId = (res.board && res.board.boardId) || boardId
      const originNodeId = (res.board && res.board.originNodeId) || 'origin'
      const rawNodes = Array.isArray(res.nodes) ? res.nodes : []
      const rawEdges = Array.isArray(res.edges) ? res.edges : []
      const prefs = readBoardPrefs(resolvedBoardId, storage)
      const hasOriginSelection = Boolean(res.board && res.board.originSelection && String(res.board.originSelection).trim())
      const placed = await resolveInitialOrIncrementalLayout(
        rawNodes,
        rawEdges,
        originNodeId,
        targetNodeId,
        (prefs && prefs.layoutMode) || 'layered',
        hasOriginSelection,
      )
      if (placed.updates.length > 0) {
        rpc('upstreamBoardUpdate', {
          boardId: resolvedBoardId,
          op: 'updatePositions',
          positions: placed.updates,
        }).catch(() => {})
      }
      const addedNodeIds = placed.nodes.filter((n) => n && !prevNodeIds.has(n.nodeId)).map((n) => n.nodeId)
      expandNonce += 1
      patchFloat(boardId, {
        boardId: resolvedBoardId,
        board: res.board,
        nodes: placed.nodes,
        edges: rawEdges,
        lastExpandMeta:
          addedNodeIds.length > 0 ? { parentNodeId: targetNodeId, addedNodeIds, nonce: expandNonce } : null,
        busy: false,
        stageText: '',
        error: '',
      })
      return res
    } catch (error) {
      stopPolling(boardId)
      patchFloat(boardId, { busy: false, stageText: '', error: String((error && error.message) || error) })
      return { ok: false, error: String((error && error.message) || error) }
    }
  }

  async function synthesizeBoard(boardId) {
    if (!isEnabled() || !boardId) return null
    const fl = currentFloats().find((f) => f && f.boardId === boardId)
    if (!fl || fl.busy) return null
    startPolling(boardId, '正在沿已探索支流重串原点…')
    try {
      const res = await rpc('upstreamBoardSynthesize', { boardId })
      stopPolling(boardId)
      if (!res || !res.ok) {
        patchFloat(boardId, { busy: false, stageText: '', error: (res && res.error) || '重串原点失败' })
        return res
      }
      patchFloat(boardId, (cur) => ({
        board: res.board || Object.assign({}, cur.board, { synthesisText: res.synthesisText || '' }),
        busy: false,
        stageText: '',
        error: '',
      }))
      return res
    } catch (error) {
      stopPolling(boardId)
      patchFloat(boardId, { busy: false, stageText: '', error: String((error && error.message) || error) })
      return { ok: false, error: String((error && error.message) || error) }
    }
  }

  async function auditBoard(boardId) {
    if (!isEnabled() || !boardId) return null
    const fl = currentFloats().find((f) => f && f.boardId === boardId)
    if (!fl || fl.busy) return null
    const prevNodeIds = new Set((fl.nodes || []).map((n) => n && n.nodeId).filter(Boolean))
    startPolling(boardId, '正在执行整墙严谨审计（红线）…')
    try {
      const res = await rpc('upstreamBoardAudit', { boardId })
      stopPolling(boardId)
      if (!res || !res.ok) {
        patchFloat(boardId, { busy: false, stageText: '', error: (res && res.error) || '整墙审计失败' })
        return res
      }
      const resolvedBoardId = (res.board && res.board.boardId) || boardId
      const originNodeId = (res.board && res.board.originNodeId) || 'origin'
      const rawNodes = Array.isArray(res.nodes) ? res.nodes : []
      const rawEdges = Array.isArray(res.edges) ? res.edges : []
      const prefs = readBoardPrefs(resolvedBoardId, storage)
      const hasOriginSelection = Boolean(res.board && res.board.originSelection && String(res.board.originSelection).trim())
      const placed = await resolveInitialOrIncrementalLayout(
        rawNodes,
        rawEdges,
        originNodeId,
        originNodeId,
        (prefs && prefs.layoutMode) || 'layered',
        hasOriginSelection,
      )
      if (placed.updates.length > 0) {
        rpc('upstreamBoardUpdate', {
          boardId: resolvedBoardId,
          op: 'updatePositions',
          positions: placed.updates,
        }).catch(() => {})
      }
      const addedNodeIds = placed.nodes.filter((n) => n && !prevNodeIds.has(n.nodeId)).map((n) => n.nodeId)
      expandNonce += 1
      patchFloat(boardId, {
        boardId: resolvedBoardId,
        board: res.board,
        nodes: placed.nodes,
        edges: rawEdges,
        lastExpandMeta:
          addedNodeIds.length > 0 ? { parentNodeId: originNodeId, addedNodeIds, nonce: expandNonce } : null,
        busy: false,
        stageText: '',
        error: '',
      })
      return res
    } catch (error) {
      stopPolling(boardId)
      patchFloat(boardId, { busy: false, stageText: '', error: String((error && error.message) || error) })
      return { ok: false, error: String((error && error.message) || error) }
    }
  }

  async function updateBoard(boardId, payload = {}) {
    if (!isEnabled() || !boardId) return null
    const op = String(payload.op || 'patch')
    // Optimistic local patch for snappy UI responsiveness.
    if (op === 'moveNode' || op === 'updateNode') {
      if (payload.understood === false && payload.nodeId) {
        const curPrefs = readBoardPrefs(boardId, storage)
        if (curPrefs) {
          const nextHidden = Array.isArray(curPrefs.hiddenNodeIds)
            ? curPrefs.hiddenNodeIds.filter((id) => id !== payload.nodeId)
            : undefined
          const nextUnhidden = Array.isArray(curPrefs.unhiddenNodeIds)
            ? curPrefs.unhiddenNodeIds.filter((id) => id !== payload.nodeId)
            : undefined
          if (nextHidden || nextUnhidden) {
            writeBoardPrefs(
              boardId,
              Object.assign(
                {},
                nextHidden ? { hiddenNodeIds: nextHidden } : null,
                nextUnhidden ? { unhiddenNodeIds: nextUnhidden } : null,
              ),
              storage,
            )
          }
        }
      }
      patchFloat(boardId, (cur) => ({
        nodes: (cur.nodes || []).map((n) =>
          n.nodeId === payload.nodeId
            ? Object.assign({}, n, {
                ...(payload.posX !== undefined ? { posX: payload.posX } : {}),
                ...(payload.posY !== undefined ? { posY: payload.posY } : {}),
                ...(payload.posManual !== undefined ? { posManual: payload.posManual } : {}),
                ...(payload.understood !== undefined ? { understood: payload.understood } : {}),
                ...(payload.collapsedBranch !== undefined ? { collapsedBranch: Boolean(payload.collapsedBranch) } : {}),
              })
            : n,
        ),
      }))
    } else if (op === 'updatePositions') {
      const items = (Array.isArray(payload.positions) ? payload.positions : [])
        .filter((item) => item && item.nodeId && Number.isFinite(Number(item.posX)) && Number.isFinite(Number(item.posY)))
        .map((item) => ({
          nodeId: String(item.nodeId),
          posX: Math.round(Number(item.posX)),
          posY: Math.round(Number(item.posY)),
          posManual: item.posManual === false ? false : true,
        }))
      if (items.length === 0) return { ok: true }
      const byId = new Map(items.map((it) => [it.nodeId, it]))
      patchFloat(boardId, (cur) => ({
        nodes: (cur.nodes || []).map((n) => {
          const hit = byId.get(n.nodeId)
          return hit ? Object.assign({}, n, { posX: hit.posX, posY: hit.posY, posManual: hit.posManual }) : n
        }),
      }))
      return rpc('upstreamBoardUpdate', { boardId, op: 'updatePositions', positions: items }).catch(() => null)
    } else if (op === 'autoArrange') {
      const fl = currentFloats().find((f) => f && f.boardId === boardId)
      const lay = fl ? await ensureLayout() : null
      if (fl && lay) {
        const prefs = readBoardPrefs(boardId, storage)
        const mode = payload.layoutMode || (prefs && prefs.layoutMode) || 'layered'
        const hasOriginSelection = Boolean(fl.board && fl.board.originSelection && String(fl.board.originSelection).trim())
        const arranged = lay.computeBoardLayout(fl.nodes, fl.edges, {
          originNodeId: (fl.board && fl.board.originNodeId) || 'origin',
          mode,
          forceAuto: true,
          nodeSizes: payload.nodeSizes || null,
          hasOriginSelection,
        })
        const positions = (fl.nodes || []).map((n) => {
          const r = arranged.positions[n.nodeId] || { x: 0, y: 0 }
          return { nodeId: n.nodeId, posX: r.x, posY: r.y, posManual: false }
        })
        writeBoardPrefs(boardId, { layoutMode: mode }, storage)
        patchFloat(boardId, (cur) => ({
          nodes: (cur.nodes || []).map((n) => {
            const r = arranged.positions[n.nodeId]
            return r ? Object.assign({}, n, { posX: r.x, posY: r.y, posManual: false }) : n
          }),
        }))
        return rpc('upstreamBoardUpdate', { boardId, op: 'autoArrange', positions }).catch(() => null)
      }
    } else if (op !== 'deleteNode') {
      patchFloat(boardId, (cur) => ({
        board: Object.assign({}, cur.board, {
          ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
          ...(typeof payload.auditEnabled === 'boolean' ? { auditEnabled: payload.auditEnabled } : {}),
          ...(typeof payload.modelSpec === 'string' ? { modelSpec: payload.modelSpec } : {}),
          ...(Array.isArray(payload.extraFiles) ? { extraFiles: payload.extraFiles } : {}),
          ...(typeof payload.viewMode === 'string' ? { viewMode: payload.viewMode } : {}),
          ...(payload.viewport ? { viewport: payload.viewport } : {}),
        }),
      }))
    }

    const res = await rpc('upstreamBoardUpdate', Object.assign({ boardId }, payload)).catch(() => null)
    if (op === 'deleteNode' && res && res.ok) {
      patchFloat(boardId, (cur) => ({
        board: res.board || cur.board,
        nodes: Array.isArray(res.nodes) ? res.nodes : cur.nodes,
        edges: Array.isArray(res.edges) ? res.edges : cur.edges,
        selectedNodeId:
          cur.selectedNodeId === payload.nodeId
            ? (cur.board && cur.board.originNodeId) || 'origin'
            : cur.selectedNodeId,
        drawerOpen: cur.selectedNodeId === payload.nodeId ? false : cur.drawerOpen,
      }))
    }
    return res
  }

  async function moveNodes(boardId, positions = []) {
    return updateBoard(boardId, { op: 'updatePositions', positions })
  }

  async function toggleCollapseBranch(boardId, nodeId, collapsedBranch) {
    return updateBoard(boardId, {
      op: 'updateNode',
      nodeId,
      collapsedBranch: Boolean(collapsedBranch),
    })
  }

  function selectNode(boardId, nodeId, options = {}) {
    patchFloat(boardId, (cur) => ({
      selectedNodeId: nodeId,
      focusNodeId: options.enterFocus ? nodeId : cur.focusNodeId,
      drawerOpen: options.openDrawer !== undefined ? Boolean(options.openDrawer) : !options.enterFocus,
      board: options.enterFocus ? Object.assign({}, cur.board, { viewMode: 'focus' }) : cur.board,
    }))
    if (options.enterFocus) {
      rpc('upstreamBoardUpdate', { boardId, op: 'patch', viewMode: 'focus' }).catch(() => {})
    }
  }

  function closeDrawer(boardId) {
    patchFloat(boardId, { drawerOpen: false })
  }

  async function addExtraFiles(boardId, paths = []) {
    const fl = currentFloats().find((f) => f && f.boardId === boardId)
    if (!fl || !fl.board) return
    const existing = Array.isArray(fl.board.extraFiles) ? fl.board.extraFiles : []
    const merged = Array.from(new Set(existing.concat((Array.isArray(paths) ? paths : []).filter(Boolean)))).slice(
      0,
      24,
    )
    await updateBoard(boardId, { op: 'patch', extraFiles: merged })
    setTip(`已添加补充线索文件（共 ${merged.length} 个）`)
  }

  async function removeExtraFile(boardId, filePath) {
    const fl = currentFloats().find((f) => f && f.boardId === boardId)
    if (!fl || !fl.board) return
    const next = (Array.isArray(fl.board.extraFiles) ? fl.board.extraFiles : []).filter((p) => p !== filePath)
    await updateBoard(boardId, { op: 'patch', extraFiles: next })
  }

  async function cancelRun(boardId) {
    stopPolling(boardId)
    patchFloat(boardId, { busy: false, stageText: '' })
    return rpc('upstreamBoardCancel', { boardId }).catch(() => null)
  }

  async function closeBoard(boardId) {
    stopPolling(boardId)
    patch({ upstreamFloats: currentFloats().filter((f) => f && f.boardId !== boardId) })
    await rpc('upstreamBoardClose', { boardId }).catch(() => {})
  }

  async function deleteBoard(boardId) {
    stopPolling(boardId)
    patch({ upstreamFloats: currentFloats().filter((f) => f && f.boardId !== boardId) })
    const res = await rpc('upstreamBoardDelete', { boardId }).catch(() => null)
    if (res && res.ok) {
      clearBoardPrefsById(boardId, storage)
      setTip('已删除该溯流证据墙')
    }
    return res
  }

  async function jumpToSource(boardId, node) {
    if (!node || !node.sourceVerified || !node.sourcePath) return false
    const fl = currentFloats().find((f) => f && f.boardId === boardId)
    const target = {
      path: node.sourcePath,
      lineStart: node.sourceLineStart || 1,
      lineEnd: node.sourceLineEnd || node.sourceLineStart || 1,
      quote: node.sourceQuote || '',
      nonce: Date.now(),
    }
    const st = getState()
    const windows = st && Array.isArray(st.windows) ? st.windows : []
    const originWin =
      fl && fl.originWindowId
        ? windows.find((w) => w && String(w.id) === String(fl.originWindowId) && w.kind !== 'trash')
        : null
    if (originWin && onJumpInWindow) {
      await onJumpInWindow(originWin.id, target)
      return true
    }
    if (onOpenWindowForSource) {
      const newWinId = await onOpenWindowForSource(target)
      if (newWinId && fl) patchFloat(boardId, { originWindowId: String(newWinId) })
      return true
    }
    return false
  }

  async function openDiagnostics(options = {}) {
    if (!isEnabled()) return
    const boardId = String((options && options.boardId) || '')
    const cwd = String((options && options.cwd) || '')
    patch({
      upstreamDiag: {
        open: true,
        loading: true,
        boardId,
        scope: boardId ? 'board' : 'all',
        cwd,
        runs: [],
        logPath: '',
        logBytes: 0,
        probe: null,
        error: '',
      },
    })
    await Promise.all([refreshDiagnostics({ boardId, scope: boardId ? 'board' : 'all' }), runDiagProbe(cwd)])
  }

  async function refreshDiagnostics(options = {}) {
    const st = getState()
    const cur = (st && st.upstreamDiag) || {}
    const scope = options.scope || cur.scope || 'all'
    const boardId = scope === 'board' ? options.boardId || cur.boardId || '' : ''
    try {
      const res = await rpc('upstreamDiagGet', { boardId })
      const latest = (getState() && getState().upstreamDiag) || {}
      patch({
        upstreamDiag: Object.assign({}, latest, {
          loading: false,
          scope,
          runs: res && res.ok && Array.isArray(res.runs) ? res.runs : [],
          logPath: (res && res.logPath) || '',
          logBytes: Number((res && res.logBytes) || 0),
          error: res && res.ok === false ? res.error || '' : '',
        }),
      })
    } catch (error) {
      const latest = (getState() && getState().upstreamDiag) || {}
      patch({
        upstreamDiag: Object.assign({}, latest, {
          loading: false,
          error: String((error && error.message) || error),
        }),
      })
    }
  }

  async function runDiagProbe(cwd = '') {
    try {
      const res = await rpc('upstreamDiagProbe', { cwd: String(cwd || '') })
      const latest = (getState() && getState().upstreamDiag) || {}
      patch({ upstreamDiag: Object.assign({}, latest, { probe: res || null }) })
      return res
    } catch {
      return null
    }
  }

  function closeDiagnostics() {
    const latest = (getState() && getState().upstreamDiag) || {}
    patch({ upstreamDiag: Object.assign({}, latest, { open: false }) })
  }

  async function resetAll() {
    for (const bid of Array.from(pollTimers.keys())) stopPolling(bid)
    const res = await rpc('upstreamResetAll', {})
    if (!res || !res.ok) {
      setTip((res && res.error) || '一键清零失败')
      return res
    }
    clearBoardPrefsAll(storage)
    const latestDiag = (getState() && getState().upstreamDiag) || {}
    patch({
      upstreamFloats: [],
      upstreamSelectionBar: null,
      upstreamDiag: Object.assign({}, latestDiag, {
        runs: [],
        logBytes: 0,
        boardId: '',
        scope: 'all',
      }),
    })
    setTip(
      `已清零：清除 ${Number(res.clearedBoards) || 0} 面证据墙、${Number(res.purgedSessions) || 0} 个隐藏会话、${formatBytesShort(res.clearedDiagBytes)} 诊断日志`,
    )
    if (latestDiag.open) {
      runDiagProbe(latestDiag.cwd || '').catch(() => {})
    }
    return res
  }

  function dispose() {
    disposed = true
    for (const bid of Array.from(pollTimers.keys())) stopPolling(bid)
  }

  return {
    listBoards,
    openBoard,
    startBoard,
    expandNode,
    synthesizeBoard,
    auditBoard,
    updateBoard,
    moveNodes,
    toggleCollapseBranch,
    selectNode,
    closeDrawer,
    addExtraFiles,
    removeExtraFile,
    focusFloat,
    updateFloatBounds,
    cancelRun,
    closeBoard,
    deleteBoard,
    jumpToSource,
    openDiagnostics,
    refreshDiagnostics,
    runDiagProbe,
    closeDiagnostics,
    resetAll,
    dispose,
  }
}

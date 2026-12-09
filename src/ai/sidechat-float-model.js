/**
 * Pure state helpers for Sidechat ("顺便问一句") floating windows (Wave 2).
 * Extracted from `sidechat-float.js` so `client.js` keeps pure state transitions
 * eagerly while the draggable/resizable floating window UI lazy-loads inside
 * `client-ui-overlays.js`.
 *
 * Zero module-level mutable state.
 */

export const SIDECHAT_MAX_FLOATS = 3
export const SIDECHAT_Z_BASE = 9640
export const SIDECHAT_Z_MAX = 9649

const DEFAULT_FLOAT_WIDTH = 440
const DEFAULT_FLOAT_HEIGHT = 500
const MIN_FLOAT_WIDTH = 340
const MIN_FLOAT_HEIGHT = 300

function finiteNum(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

export function clampFloatBounds(bounds, vwArg, vhArg) {
  const b = bounds && typeof bounds === 'object' ? bounds : {}
  const vw = finiteNum(vwArg, typeof window !== 'undefined' ? window.innerWidth : 1280)
  const vh = finiteNum(vhArg, typeof window !== 'undefined' ? window.innerHeight : 760)
  const maxW = Math.max(MIN_FLOAT_WIDTH, vw - 16)
  const maxH = Math.max(MIN_FLOAT_HEIGHT, vh - 48)
  const width = Math.max(MIN_FLOAT_WIDTH, Math.min(maxW, finiteNum(b.width, DEFAULT_FLOAT_WIDTH)))
  const height = Math.max(MIN_FLOAT_HEIGHT, Math.min(maxH, finiteNum(b.height, DEFAULT_FLOAT_HEIGHT)))
  const maxLeft = Math.max(8, vw - 120)
  const maxTop = Math.max(36, vh - 60)
  const left = Math.max(8, Math.min(maxLeft, finiteNum(b.left, 16)))
  const top = Math.max(36, Math.min(maxTop, finiteNum(b.top, 72)))
  if (b.left === left && b.top === top && b.width === width && b.height === height) return b
  return { left, top, width, height }
}

function hasActiveSidechatWork(f) {
  if (!f || typeof f !== 'object') return false
  if (f.busy || f.hasPending || f.promoting) return true
  const ai = f.ai && typeof f.ai === 'object' ? f.ai : null
  if (!ai) return false
  if (ai.busy || ai.sending) return true
  if (Array.isArray(ai.pending) && ai.pending.length > 0) return true
  if (ai.nativePending && (Array.isArray(ai.nativePending) ? ai.nativePending.length > 0 : true)) return true
  return false
}

export function defaultFloatBounds(slotIndex = 0) {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 760
  const width = Math.min(DEFAULT_FLOAT_WIDTH, Math.max(MIN_FLOAT_WIDTH, vw - 48))
  const height = Math.min(DEFAULT_FLOAT_HEIGHT, Math.max(MIN_FLOAT_HEIGHT, vh - 96))
  const stagger = (slotIndex % 4) * 28
  const left = Math.max(16, Math.min(vw - width - 16, Math.round(vw - width - 44 - stagger)))
  const top = Math.max(44, Math.min(vh - height - 24, Math.round(72 + stagger)))
  return { left, top, width, height }
}

/**
 * Compact float zIndices so they stay strictly inside `[SIDECHAT_Z_BASE, SIDECHAT_Z_MAX]`
 * (`9640..9649`) while preserving their exact relative stacking order.
 */
export function normalizeFloatZIndices(floats) {
  const list = Array.isArray(floats) ? floats.filter(Boolean) : []
  if (list.length === 0) return []
  const order = list
    .map((f, idx) => ({ idx, z: finiteNum(f.zIndex, SIDECHAT_Z_BASE + idx) }))
    .sort((a, b) => (a.z !== b.z ? a.z - b.z : a.idx - b.idx))
  const rankByIdx = new Map()
  order.forEach((entry, rank) => {
    rankByIdx.set(entry.idx, Math.min(SIDECHAT_Z_MAX, SIDECHAT_Z_BASE + rank))
  })
  return list.map((f, idx) => {
    const nextZ = rankByIdx.get(idx)
    return f.zIndex === nextZ ? f : Object.assign({}, f, { zIndex: nextZ })
  })
}

function topZAfter(floats, targetSessionId) {
  const list = Array.isArray(floats) ? floats : []
  let maxZ = SIDECHAT_Z_BASE - 1
  for (const f of list) {
    if (!f || f.sessionId === targetSessionId) continue
    const z = finiteNum(f.zIndex, SIDECHAT_Z_BASE)
    if (z > maxZ) maxZ = z
  }
  return maxZ + 1
}

function finalizeZOrder(floats, focusedSessionId) {
  const candidateZ = topZAfter(floats, focusedSessionId)
  const bumped = floats.map((f) =>
    f && f.sessionId === focusedSessionId ? Object.assign({}, f, { zIndex: candidateZ }) : f,
  )
  if (candidateZ <= SIDECHAT_Z_MAX) return bumped
  return normalizeFloatZIndices(bumped)
}

/**
 * Open a new sidechat float or focus an already-open float for `nextFloat.sessionId`.
 * Enforces max 3 open floats, singleton per sessionId, and LRU eviction skipping
 * any float that is `busy` or `hasPending`.
 */
export function openOrFocusFloat(floats, nextFloat, options = {}) {
  const list = Array.isArray(floats) ? floats.filter(Boolean) : []
  const incoming = nextFloat && typeof nextFloat === 'object' ? nextFloat : null
  const sid = String((incoming && incoming.sessionId) || '').trim()
  if (!sid) return { ok: false, floats: list.slice(), reason: 'invalid' }

  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const maxFloats = Math.max(1, Math.floor(finiteNum(options.maxFloats, SIDECHAT_MAX_FLOATS)))
  const ts = now()

  // 1. Singleton focus if already open.
  const existing = list.find((f) => f && f.sessionId === sid)
  if (existing) {
    const merged = list.map((f) => {
      if (!f || f.sessionId !== sid) return f
      return Object.assign({}, f, {
        title: incoming.title || f.title,
        parentTitle: incoming.parentTitle || f.parentTitle,
        parentWinId: incoming.parentWinId || f.parentWinId,
        parentSessionId: incoming.parentSessionId || f.parentSessionId,
        workspacePath: incoming.workspacePath || f.workspacePath,
        forkAtSeq: incoming.forkAtSeq !== undefined && incoming.forkAtSeq !== null ? incoming.forkAtSeq : f.forkAtSeq,
        lastInteractedAt: ts,
      })
    })
    return {
      ok: true,
      floats: finalizeZOrder(merged, sid),
      focusedExisting: true,
    }
  }

  // 2. Evict LRU idle float when at capacity; skip busy or pending floats.
  let remaining = list.slice()
  let evicted
  if (remaining.length >= maxFloats) {
    const idleCandidates = remaining
      .filter((f) => f && !hasActiveSidechatWork(f))
      .sort((a, b) => {
        const tDiff = finiteNum(a.lastInteractedAt, 0) - finiteNum(b.lastInteractedAt, 0)
        if (tDiff !== 0) return tDiff
        return finiteNum(a.zIndex, SIDECHAT_Z_BASE) - finiteNum(b.zIndex, SIDECHAT_Z_BASE)
      })
    if (idleCandidates.length === 0) {
      return { ok: false, floats: list.slice(), reason: 'all-busy' }
    }
    evicted = idleCandidates[0]
    remaining = remaining.filter((f) => f && f.sessionId !== evicted.sessionId)
  }

  const created = Object.assign(
    {
      parentSessionId: '',
      parentWinId: '',
      parentTitle: '',
      workspacePath: '',
      forkAtSeq: null,
      title: '顺便问一句',
      busy: false,
      hasPending: false,
      bounds: defaultFloatBounds(remaining.length),
      ai: null,
    },
    incoming,
    {
      sessionId: sid,
      lastInteractedAt: ts,
    },
  )
  const nextList = finalizeZOrder(remaining.concat([created]), sid)
  return {
    ok: true,
    floats: nextList,
    ...(evicted ? { evicted } : {}),
    focusedExisting: false,
  }
}

/** Focus an existing float, updating `lastInteractedAt` and z-order inside 9640..9649. */
export function focusFloat(floats, sessionId, options = {}) {
  const list = Array.isArray(floats) ? floats.filter(Boolean) : []
  const sid = String(sessionId || '').trim()
  if (!sid || !list.some((f) => f && f.sessionId === sid)) return list
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const ts = now()
  const touched = list.map((f) => (f && f.sessionId === sid ? Object.assign({}, f, { lastInteractedAt: ts }) : f))
  return finalizeZOrder(touched, sid)
}

/** Remove one float by `sessionId`. */
export function closeFloatById(floats, sessionId) {
  const list = Array.isArray(floats) ? floats.filter(Boolean) : []
  const sid = String(sessionId || '').trim()
  if (!sid) return list
  return list.filter((f) => f && f.sessionId !== sid)
}

/**
 * Derive the next `busy` flag sequentially across a frame batch (handling
 * opening snapshots of already-finished turns, mid-tool snapshots with
 * `conv.activeTurn > 0`, and mixed `[turn/end, turn/start]` batches).
 */
export function deriveSidechatBusyFromFrames(prevBusy, conv, frames) {
  let nextBusy = Boolean(prevBusy)
  for (const frame of Array.isArray(frames) ? frames : []) {
    if (!frame || typeof frame !== 'object') continue
    if (frame.type === 'snapshot') {
      nextBusy = Boolean((conv && conv.live) || (conv && Number(conv.activeTurn) > 0))
    } else if (frame.type === 'assistant-stream') {
      const inner = frame.frame && typeof frame.frame === 'object' ? frame.frame : null
      if (inner && (inner.type === 'start' || inner.type === 'chunk')) nextBusy = true
    } else if (frame.type === 'event' && frame.event) {
      const tName = frame.event.type
      if (tName === 'turn/end' || tName === 'turn/error' || tName === 'turn/cancelled') {
        nextBusy = false
      } else if (tName === 'turn/start' || tName === 'tool/call' || tName === 'tool/result') {
        nextBusy = true
      }
    }
  }
  return nextBusy
}

/**
 * Strict verbatim Markdown blockquote formatter for "带入主对话".
 * Prefixes every line with `> ` without rewriting, trimming, or losing a single character.
 */
export function formatVerbatimQuote(text) {
  const raw = String(text === undefined || text === null ? '' : text)
  if (!raw) return ''
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => '> ' + line)
    .join('\n')
}

/**
 * Append a strict verbatim Markdown quote to the parent window's AI composer draft,
 * reveal the AI panel and focus the input — NEVER auto-sending.
 * When the parent window is closed, copies the exact verbatim text to the system
 * clipboard and shows the fallback notice.
 */
export function bringVerbatimTextToMain(options = {}) {
  const rawText = String(options.rawText === undefined || options.rawText === null ? '' : options.rawText)
  if (!rawText) return { ok: false, reason: 'empty' }
  const parentWinId = String(options.parentWinId || '').trim()
  const windowById = typeof options.windowById === 'function' ? options.windowById : () => null
  const setWindowInput = typeof options.setWindowInput === 'function' ? options.setWindowInput : null
  const showAiPanel = typeof options.showAiPanel === 'function' ? options.showAiPanel : null
  const bringToFront = typeof options.bringToFront === 'function' ? options.bringToFront : null
  const focusInput = typeof options.focusInput === 'function' ? options.focusInput : null
  const copyText = typeof options.copyText === 'function' ? options.copyText : null
  const setTip = typeof options.setTip === 'function' ? options.setTip : null

  const parentWin = parentWinId ? windowById(parentWinId) : null
  if (parentWin && parentWin.kind !== 'trash' && setWindowInput) {
    const quote = formatVerbatimQuote(rawText)
    const existing = String(parentWin.input || '')
    const nextDraft = existing.trim().length > 0 ? existing.replace(/\s+$/, '') + '\n\n' + quote : quote
    setWindowInput(parentWin.id, nextDraft, nextDraft.length)
    if (showAiPanel) showAiPanel(parentWin.id)
    if (bringToFront) bringToFront(parentWin.id)
    if (focusInput) focusInput(parentWin.id)
    if (setTip) setTip('已带入主对话输入框')
    return { ok: true, mode: 'draft', text: nextDraft }
  }

  if (copyText) copyText(rawText)
  if (setTip) setTip('原窗口已关闭，已复制原文到剪贴板')
  return { ok: true, mode: 'clipboard', text: rawText }
}

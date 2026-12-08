/**
 * Pure selection anchor & ±20-line context capture helpers for Mainline B1
 * Upstream Evidence Board（「溯流 · 证据墙」）.
 *
 * Zero module-level mutable state.
 */
import { baseName } from '../core/paths.js'

export const DEFAULT_CONTEXT_RADIUS = 20
export const MAX_CAPTURED_SELECTION_CHARS = 6000
export const UPSTREAM_SURFACE_SELECTOR =
  '.fm-preview, .fm-preview-body, .fm-ai, .fm-ai-panel, .fm-sidechat-float, .prism-canvas, .fm-upstream-float'
const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [role="textbox"]'

function safeClosest(node, selector) {
  if (!node || !selector) return null
  const el = node.nodeType === 1 ? node : node.parentElement || node.parentNode
  if (!el || typeof el.closest !== 'function') return null
  try {
    return el.closest(selector)
  } catch {
    return null
  }
}

function getAttr(el, name) {
  if (!el || typeof el.getAttribute !== 'function') return ''
  return String(el.getAttribute(name) || '')
}

/** Extract exact ±radius lines around `lineStart..lineEnd` given a 1-based `lineOffset`. */
export function extractLinesContext(fullText, lineStart, lineEnd, options = {}) {
  const radius = Math.max(1, Math.min(100, Math.round(Number(options.radius) || DEFAULT_CONTEXT_RADIUS)))
  const lineOffset = Math.max(1, Math.round(Number(options.lineOffset) || 1))
  const lines = String(fullText == null ? '' : fullText)
    .replace(/\r\n?/g, '\n')
    .split('\n')
  if (lines.length === 0) {
    return { lineStart: null, lineEnd: null, contextBefore: '', contextAfter: '' }
  }

  const maxLine = lineOffset + lines.length - 1
  const rawStart = Number.isFinite(Number(lineStart)) ? Math.round(Number(lineStart)) : lineOffset
  const rawEnd = Number.isFinite(Number(lineEnd)) ? Math.round(Number(lineEnd)) : rawStart
  const clampedStart = Math.max(lineOffset, Math.min(maxLine, Math.min(rawStart, rawEnd)))
  const clampedEnd = Math.max(clampedStart, Math.min(maxLine, Math.max(rawStart, rawEnd)))

  const startIdx = clampedStart - lineOffset
  const endIdx = clampedEnd - lineOffset
  const beforeStart = Math.max(0, startIdx - radius)
  const afterEnd = Math.min(lines.length, endIdx + 1 + radius)

  return {
    lineStart: clampedStart,
    lineEnd: clampedEnd,
    contextBefore: lines.slice(beforeStart, startIdx).join('\n'),
    contextAfter: lines.slice(endIdx + 1, afterEnd).join('\n'),
  }
}

/** Locate `selectedText` inside raw text (for rendered Markdown / AI message / Prism prose) and extract ±20 lines. */
export function anchorQuoteInText(fullText, selectedText, options = {}) {
  const text = String(fullText == null ? '' : fullText).replace(/\r\n?/g, '\n')
  const query = String(selectedText == null ? '' : selectedText)
    .replace(/\r\n?/g, '\n')
    .trim()
  const lineOffset = Math.max(1, Math.round(Number(options.lineOffset) || 1))
  if (!text || !query) {
    return { lineStart: null, lineEnd: null, contextBefore: '', contextAfter: '' }
  }

  let matchIdx = text.indexOf(query)
  if (matchIdx < 0) {
    // Fallback: match the first non-empty line or first 48 chars (rendered Markdown collapses markdown syntax).
    const firstLine = query
      .split('\n')
      .map((s) => s.trim())
      .find((s) => s.length >= 4)
    if (firstLine) {
      matchIdx = text.indexOf(firstLine)
      if (matchIdx < 0 && firstLine.length > 32) {
        matchIdx = text.indexOf(firstLine.slice(0, 32))
      }
    }
  }
  if (matchIdx < 0) {
    return { lineStart: null, lineEnd: null, contextBefore: '', contextAfter: '' }
  }

  const beforePrefix = text.slice(0, matchIdx)
  const startZero = beforePrefix.split('\n').length - 1
  const spanLines = Math.max(1, query.split('\n').length)
  const lineStart = lineOffset + startZero
  const lineEnd = lineStart + spanLines - 1
  return extractLinesContext(text, lineStart, lineEnd, {
    radius: options.radius || DEFAULT_CONTEXT_RADIUS,
    lineOffset,
  })
}

function joinWorkspaceRelativePath(root, relPath) {
  const cleanRel = String(relPath || '').trim()
  if (!cleanRel) return ''
  if (/^([A-Za-z]:[\\/]|\\\\|\/)/.test(cleanRel)) return cleanRel
  const cleanRoot = String(root || '')
    .trim()
    .replace(/[\\/]+$/, '')
  if (!cleanRoot) return cleanRel
  const sep = cleanRoot.includes('\\') ? '\\' : '/'
  const normalizedRel = cleanRel.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep)
  return `${cleanRoot}${sep}${normalizedRel}`
}

function collectDiffCardText(diffCard, diffData, relFile) {
  if (diffCard && typeof diffCard.querySelectorAll === 'function') {
    try {
      const lineEls = Array.from(diffCard.querySelectorAll('.fm-diff-line'))
      if (lineEls.length > 0) {
        return lineEls
          .map((el) => {
            const codeEl = typeof el.querySelector === 'function' ? el.querySelector('.fm-diff-code') : null
            return String((codeEl && codeEl.textContent) || el.textContent || '')
          })
          .join('\n')
      }
    } catch {
      /* fallback below */
    }
  }
  if (diffData && typeof diffData === 'object') {
    if (diffData.filePatches && relFile && diffData.filePatches[relFile] && diffData.filePatches[relFile].unifiedDiff) {
      return String(diffData.filePatches[relFile].unifiedDiff)
    }
    if (typeof diffData.unifiedDiff === 'string' && diffData.unifiedDiff) {
      return diffData.unifiedDiff
    }
  }
  return ''
}

function readDataLineFromNode(node) {
  const lineEl = safeClosest(node, '[data-line]')
  if (!lineEl) return null
  const val = Number(getAttr(lineEl, 'data-line'))
  return Number.isFinite(val) && val >= 1 ? Math.round(val) : null
}

function resolveWindowIdFromNode(node) {
  const winEl = safeClosest(node, '.fm-win')
  if (winEl) {
    const id = getAttr(winEl, 'data-win-id') || getAttr(winEl, 'data-fm-win-id')
    if (id) return id
  }
  const sidechatEl = safeClosest(node, '.fm-sidechat-float')
  if (sidechatEl) {
    const pid = getAttr(sidechatEl, 'data-parent-win-id')
    if (pid) return pid
  }
  const upEl = safeClosest(node, '.fm-upstream-float')
  if (upEl) {
    const wid = getAttr(upEl, 'data-origin-win-id')
    if (wid) return wid
  }
  return ''
}

function detectSurfaceKind(node) {
  if (safeClosest(node, '.fm-upstream-float')) return 'upstream'
  if (safeClosest(node, '.prism-canvas')) return 'prism'
  if (safeClosest(node, '.fm-preview, .fm-preview-body')) return 'preview'
  if (safeClosest(node, '.fm-ai, .fm-ai-panel, .fm-sidechat-float')) return 'ai-message'
  return ''
}

/**
 * Capture a structured upstream trace anchor from a DOM Selection (or explicit text + targetNode).
 * Returns `null` if the selection is empty (<2 chars), inside an editable field, or outside readable surfaces.
 */
export function captureSelectionAnchor({ selection, targetNode, explicitText, state } = {}) {
  const rawText =
    typeof explicitText === 'string'
      ? explicitText
      : selection && !selection.isCollapsed
        ? String(selection.toString() || '')
        : ''
  const selectedText = rawText.trim()
  if (selectedText.length < 2) return null

  const anchorNode = (selection && selection.anchorNode) || targetNode || null
  const focusNode = (selection && selection.focusNode) || anchorNode || null
  if (!anchorNode) return null

  if (safeClosest(anchorNode, EDITABLE_SELECTOR) || safeClosest(focusNode, EDITABLE_SELECTOR)) {
    return null
  }
  const inSurface =
    Boolean(safeClosest(anchorNode, UPSTREAM_SURFACE_SELECTOR)) ||
    Boolean(safeClosest(focusNode, UPSTREAM_SURFACE_SELECTOR))
  if (!inSurface) return null

  const originSurface = detectSurfaceKind(anchorNode) || detectSurfaceKind(focusNode) || 'preview'
  const originWindowId = resolveWindowIdFromNode(anchorNode) || resolveWindowIdFromNode(focusNode)
  const windows = state && Array.isArray(state.windows) ? state.windows : []
  const win = originWindowId ? windows.find((w) => w && String(w.id) === String(originWindowId)) || null : null

  let workspaceRoot = (win && win.path) || ''
  let originFilePath = ''
  let originFileName = ''
  let originLineStart = null
  let originLineEnd = null
  let contextBefore = ''
  let contextAfter = ''

  if (originSurface === 'preview' && win) {
    const diffCard = safeClosest(anchorNode, '.fm-diff-card') || safeClosest(focusNode, '.fm-diff-card')
    const diffData = win.previewDiffData && typeof win.previewDiffData === 'object' ? win.previewDiffData : null
    const showingDiff = Boolean(diffCard || (diffData && diffData.mode !== 'file'))

    const startLineDom = readDataLineFromNode(anchorNode)
    const endLineDom = readDataLineFromNode(focusNode)

    if (showingDiff) {
      const diffRel = getAttr(diffCard, 'data-diff-file') || String((diffData && diffData.path) || '').trim()
      originFilePath = diffRel
        ? joinWorkspaceRelativePath(workspaceRoot, diffRel)
        : String(win.previewPath || '').trim()
      originFileName = baseName(originFilePath || diffRel) || 'Git Diff'

      if (startLineDom !== null || endLineDom !== null) {
        const a = startLineDom !== null ? startLineDom : endLineDom
        const b = endLineDom !== null ? endLineDom : startLineDom
        originLineStart = Math.min(a, b)
        originLineEnd = Math.max(a, b)
      }
      const diffText = collectDiffCardText(diffCard, diffData, diffRel)
      if (diffText) {
        const anchored = anchorQuoteInText(diffText, selectedText, { radius: DEFAULT_CONTEXT_RADIUS })
        contextBefore = anchored.contextBefore
        contextAfter = anchored.contextAfter
      }
    } else {
      originFilePath = String(win.previewPath || '').trim()
      originFileName = (win.previewData && win.previewData.name) || (originFilePath ? baseName(originFilePath) : '')
      const fullText = win.previewData && win.previewData.kind === 'text' ? String(win.previewData.text || '') : ''
      const lineOffset = Math.max(1, Math.round(Number(win.previewData && win.previewData.lineOffset) || 1))

      if (startLineDom !== null || endLineDom !== null) {
        const a = startLineDom !== null ? startLineDom : endLineDom
        const b = endLineDom !== null ? endLineDom : startLineDom
        const lo = Math.min(a, b)
        const hi = Math.max(a, b)
        if (fullText) {
          const ctx = extractLinesContext(fullText, lo, hi, { radius: DEFAULT_CONTEXT_RADIUS, lineOffset })
          originLineStart = ctx.lineStart
          originLineEnd = ctx.lineEnd
          contextBefore = ctx.contextBefore
          contextAfter = ctx.contextAfter
        } else {
          originLineStart = lo
          originLineEnd = hi
        }
      } else if (fullText) {
        const anchored = anchorQuoteInText(fullText, selectedText, { radius: DEFAULT_CONTEXT_RADIUS, lineOffset })
        originLineStart = anchored.lineStart
        originLineEnd = anchored.lineEnd
        contextBefore = anchored.contextBefore
        contextAfter = anchored.contextAfter
      }
    }
  } else if (originSurface === 'ai-message' || originSurface === 'prism' || originSurface === 'upstream') {
    const blockEl =
      safeClosest(
        anchorNode,
        '.fm-ai-row, .fm-ai-bubble, .fm-ai-compact-bubble, .prism-card, .fm-upstream-drawer, .fm-upstream-focus-card',
      ) || safeClosest(anchorNode, UPSTREAM_SURFACE_SELECTOR)
    const blockText = blockEl && typeof blockEl.textContent === 'string' ? blockEl.textContent : ''
    if (blockText) {
      const anchored = anchorQuoteInText(blockText, selectedText, { radius: 8 })
      contextBefore = anchored.contextBefore
      contextAfter = anchored.contextAfter
    }
    if (originSurface === 'upstream') {
      const floatEl = safeClosest(anchorNode, '.fm-upstream-float')
      const boardFile = getAttr(floatEl, 'data-origin-file-path')
      const boardRoot = getAttr(floatEl, 'data-workspace-root')
      if (boardFile) {
        originFilePath = boardFile
        originFileName = baseName(boardFile)
      }
      if (boardRoot) workspaceRoot = boardRoot
    } else if (originSurface === 'ai-message') {
      originFileName = 'AI 回复'
    } else if (originSurface === 'prism') {
      originFileName = (win && win.path ? baseName(win.path) : '') || '棱镜简报'
    }
  }

  return {
    originSurface,
    originWindowId: originWindowId || '',
    workspaceRoot,
    originFilePath,
    originFileName: originFileName || '选区文本',
    originLineStart,
    originLineEnd,
    selectedText: selectedText.slice(0, MAX_CAPTURED_SELECTION_CHARS),
    contextBefore,
    contextAfter,
  }
}

/** Clamp floating selection bar coordinates safely inside viewport bounds. */
export function clampSelectionBarPosition(rect, viewport, barSize = { width: 186, height: 34 }) {
  const vw = Math.max(320, Number((viewport && viewport.width) || 1280))
  const vh = Math.max(240, Number((viewport && viewport.height) || 720))
  const bw = Math.max(80, Number((barSize && barSize.width) || 186))
  const bh = Math.max(28, Number((barSize && barSize.height) || 34))
  const margin = 8
  const r = rect && typeof rect === 'object' ? rect : { left: 100, right: 160, top: 100, bottom: 120 }

  const preferredLeft = (Number(r.right) || Number(r.left) || 100) - bw * 0.5
  const left = Math.max(margin, Math.min(vw - bw - margin, Math.round(preferredLeft)))
  const aboveTop = (Number(r.top) || 100) - bh - 8
  const belowTop = (Number(r.bottom) || Number(r.top) || 100) + 8
  const rawTop = aboveTop >= margin ? aboveTop : belowTop
  const top = Math.max(margin, Math.min(vh - bh - margin, Math.round(rawTop)))

  return { left, top }
}

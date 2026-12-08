/**
 * Shared pure formatting & graph visibility helpers for Mainline B1 Upstream UI.
 *
 * Zero module-level mutable state.
 */
import { baseName } from '../core/paths.js'

/** Format a verified node's file + line coordinate badge (`file.js · L10–24`). */
export function formatSourceCoord(node) {
  if (!node || !node.sourcePath) return ''
  const name = baseName(node.sourcePath) || node.sourcePath
  if (node.sourceLineStart) {
    const range =
      node.sourceLineEnd && node.sourceLineEnd > node.sourceLineStart
        ? `L${node.sourceLineStart}–${node.sourceLineEnd}`
        : `L${node.sourceLineStart}`
    return `${name} · ${range}`
  }
  return name
}

/** Format byte counts compactly (`512 B`, `14.2 KB`, `1.25 MB`). */
export function formatBytesShort(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

/** Filter board nodes & edges according to the manual Red-Line (`auditEnabled`) toggle. */
export function filterVisibleBoardGraph(allNodes, allEdges, auditEnabled) {
  const nodes = Array.isArray(allNodes) ? allNodes : []
  const edges = Array.isArray(allEdges) ? allEdges : []
  const showAudit = Boolean(auditEnabled)
  const visibleNodes = nodes.filter((n) => n && (showAudit || n.kind !== 'audit'))
  const visibleIds = new Set(visibleNodes.map((n) => n.nodeId))
  const visibleEdges = edges.filter(
    (e) =>
      e &&
      visibleIds.has(e.fromNodeId) &&
      visibleIds.has(e.toNodeId) &&
      (showAudit || (!e.isAudit && e.relation !== 'conflict')),
  )
  return { visibleNodes, visibleEdges }
}

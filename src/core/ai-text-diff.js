/**
 * Shared pure text-diff and `apply_patch` parsing helpers (`src/core/ai-text-diff.js`).
 * Layer 0 (`core`): zero plugin dependencies, zero module-level mutable state.
 *
 * Shared by Host (`lib/ai-turn-diff.js`) and Client (`src/ai/rows.js`, `src/ai/native-rows.js`)
 * so left-side turn-tail counts and right-side diff windows stay 1:1 aligned.
 */

export const DEFAULT_MAX_LCS_CELLS = 160000

/** Normalize line endings and split text into diff lines (dropping a single trailing empty line). */
export function splitDiffLines(text) {
  const normalized = String(text == null ? '' : text).replace(/\r\n?/g, '\n')
  if (!normalized) return []
  const lines = normalized.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function trimCommonAffix(oldLines, newLines) {
  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }
  return { prefix, suffix }
}

/**
 * Compute LCS-based added/removed line counts between `before` and `after`
 * using O(n) space (two Uint32Array rows). Falls back to full replacement when
 * `m * n > maxCells` so large files remain bounded.
 */
export function computeLineDiffCounts(before, after, maxCells = DEFAULT_MAX_LCS_CELLS) {
  const oldLines = splitDiffLines(before)
  const newLines = splitDiffLines(after)
  const { prefix, suffix } = trimCommonAffix(oldLines, newLines)
  const m = oldLines.length - prefix - suffix
  const n = newLines.length - prefix - suffix
  const cap = Number.isFinite(Number(maxCells)) && Number(maxCells) > 0 ? Number(maxCells) : DEFAULT_MAX_LCS_CELLS
  let lcs = 0
  if (m > 0 && n > 0 && m * n <= cap) {
    let prev = new Uint32Array(n + 1)
    let cur = new Uint32Array(n + 1)
    for (let i = 0; i < m; i += 1) {
      const oldLine = oldLines[prefix + i]
      for (let j = 0; j < n; j += 1) {
        cur[j + 1] = oldLine === newLines[prefix + j] ? prev[j] + 1 : prev[j + 1] >= cur[j] ? prev[j + 1] : cur[j]
      }
      const tmp = prev
      prev = cur
      cur = tmp
    }
    lcs = prev[n]
  }
  return { added: n - lcs, removed: m - lcs }
}

/**
 * Compute full unified diff body lines (`' '`, `'-'`, `'+'`) plus added/removed
 * counts between `oldStr` and `newStr` using the same LCS boundary as
 * `computeLineDiffCounts`.
 */
export function computeUnifiedEditLines(oldStr, newStr, maxCells = DEFAULT_MAX_LCS_CELLS) {
  const oldLines = splitDiffLines(oldStr)
  const newLines = splitDiffLines(newStr)
  const { prefix, suffix } = trimCommonAffix(oldLines, newLines)

  const outLines = []
  let added = 0
  let removed = 0
  for (let i = 0; i < prefix; i += 1) outLines.push(' ' + oldLines[i])

  const m = oldLines.length - prefix - suffix
  const n = newLines.length - prefix - suffix
  const cap = Number.isFinite(Number(maxCells)) && Number(maxCells) > 0 ? Number(maxCells) : DEFAULT_MAX_LCS_CELLS
  if (m > 0 && n > 0 && m * n <= cap) {
    const cols = n + 1
    const dp = new Int32Array((m + 1) * cols)
    for (let i = m - 1; i >= 0; i -= 1) {
      const oldLine = oldLines[prefix + i]
      const rowOff = i * cols
      const nextRowOff = rowOff + cols
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[rowOff + j] =
          oldLine === newLines[prefix + j]
            ? dp[nextRowOff + j + 1] + 1
            : dp[nextRowOff + j] >= dp[rowOff + j + 1]
              ? dp[nextRowOff + j]
              : dp[rowOff + j + 1]
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (oldLines[prefix + i] === newLines[prefix + j]) {
        outLines.push(' ' + oldLines[prefix + i])
        i += 1
        j += 1
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        outLines.push('-' + oldLines[prefix + i])
        removed += 1
        i += 1
      } else {
        outLines.push('+' + newLines[prefix + j])
        added += 1
        j += 1
      }
    }
    while (i < m) {
      outLines.push('-' + oldLines[prefix + i])
      removed += 1
      i += 1
    }
    while (j < n) {
      outLines.push('+' + newLines[prefix + j])
      added += 1
      j += 1
    }
  } else {
    for (let i = prefix; i < oldLines.length - suffix; i += 1) {
      outLines.push('-' + oldLines[i])
      removed += 1
    }
    for (let i = prefix; i < newLines.length - suffix; i += 1) {
      outLines.push('+' + newLines[i])
      added += 1
    }
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) outLines.push(' ' + oldLines[i])

  return {
    lines: outLines,
    added,
    removed,
    oldCount: oldLines.length,
    newCount: newLines.length,
  }
}

/**
 * Parse a Codex/DSH `apply_patch` payload into per-file sections with raw lines
 * and deterministic added/removed counts.
 */
export function parseApplyPatchSections(patchText) {
  const rawLines = String(patchText == null ? '' : patchText)
    .replace(/\r\n?/g, '\n')
    .split('\n')
  const sections = []
  let active = null

  const flush = () => {
    if (!active) return
    sections.push(active)
    active = null
  }

  for (const line of rawLines) {
    const header = /^\*\*\*\s+(Update|Add|Delete)\s+File:\s*(.+)$/.exec(line)
    if (header) {
      flush()
      active = {
        op: header[1],
        path: String(header[2] || '').trim(),
        lines: [],
        added: 0,
        removed: 0,
      }
      continue
    }
    if (/^\*\*\*\s+(?:End Patch|Move to:)/.test(line)) {
      flush()
      continue
    }
    if (!active) continue
    active.lines.push(line)
    if (line.startsWith('@@')) continue
    if (line.startsWith('+')) active.added += 1
    else if (line.startsWith('-')) active.removed += 1
    else if (active.op === 'Add' && !line.startsWith(' ') && line !== '') active.added += 1
  }
  flush()
  return sections
}

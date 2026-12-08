/**
 * Unified & synthetic Git diff parser + unchanged-context folder for M9.8 PreviewPanel.
 * Zero module-level mutable state.
 */

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/
const DIFF_GIT_RE = /^diff --git a\/(.+?)\s+b\/(.+)$/

function normalizeDiffPath(raw, fallback = '') {
  const clean = String(raw || '')
    .replace(/^"|"$/g, '')
    .replace(/^[ab]\//, '')
    .trim()
  if (!clean || clean === '/dev/null') return fallback
  return clean
}

/**
 * Parse single- or multi-file `git show` / `git diff` unified patch text into
 * structured file cards with hunk headers, add/del/ctx line numbers, and totals.
 * Only lines inside `@@ ... @@` hunks are treated as diff hunks.
 */
export function parseUnifiedDiff(unifiedDiff, fallbackPath = '') {
  const text = String(unifiedDiff == null ? '' : unifiedDiff).replace(/\r\n?/g, '\n')
  if (!text.trim()) return []

  const lines = text.split('\n')
  const files = []
  let currentFile = null
  let currentHunk = null
  let oldLine = 0
  let newLine = 0

  const ensureFile = (fileName) => {
    if (currentFile) return currentFile
    currentFile = {
      file: fileName || fallbackPath || 'Diff',
      added: 0,
      removed: 0,
      isPureAddOrDelete: false,
      hunks: [],
    }
    files.push(currentFile)
    return currentFile
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const gitMatch = DIFF_GIT_RE.exec(line)
    if (gitMatch) {
      currentHunk = null
      const fileName = normalizeDiffPath(gitMatch[2], normalizeDiffPath(gitMatch[1], fallbackPath))
      currentFile = {
        file: fileName || fallbackPath || 'Diff',
        added: 0,
        removed: 0,
        isPureAddOrDelete: false,
        hunks: [],
      }
      files.push(currentFile)
      continue
    }

    if (line.startsWith('new file mode ') || line.startsWith('deleted file mode ')) {
      ensureFile(fallbackPath).isPureAddOrDelete = true
      continue
    }

    if (line.startsWith('--- ') && !currentHunk) {
      const f = ensureFile(fallbackPath)
      const oldP = line.slice(4).trim()
      if (oldP === '/dev/null') f.isPureAddOrDelete = true
      continue
    }

    if (line.startsWith('+++ ') && !currentHunk) {
      const f = ensureFile(fallbackPath)
      const newP = line.slice(4).trim()
      if (newP === '/dev/null') {
        f.isPureAddOrDelete = true
      } else {
        const clean = normalizeDiffPath(newP, '')
        if (clean && (!f.file || f.file === 'Diff' || f.file === fallbackPath)) {
          f.file = clean
        }
      }
      continue
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line)
    if (hunkMatch) {
      const f = ensureFile(fallbackPath)
      oldLine = Number(hunkMatch[1]) || 0
      newLine = Number(hunkMatch[3]) || 0
      currentHunk = {
        header: line,
        lines: [],
      }
      f.hunks.push(currentHunk)
      continue
    }

    if (!currentHunk) continue

    if (line.startsWith('\\ No newline at end of file')) {
      currentHunk.lines.push({ type: 'ctx', oldNo: '', newNo: '', text: line })
      continue
    }

    if (line.startsWith('+')) {
      currentFile.added += 1
      currentHunk.lines.push({
        type: 'add',
        oldNo: '',
        newNo: newLine,
        text: line.slice(1),
      })
      newLine += 1
    } else if (line.startsWith('-')) {
      currentFile.removed += 1
      currentHunk.lines.push({
        type: 'del',
        oldNo: oldLine,
        newNo: '',
        text: line.slice(1),
      })
      oldLine += 1
    } else {
      const body = line.startsWith(' ') ? line.slice(1) : line
      // Ignore trailing empty split element after final newline when outside hunk content
      if (i === lines.length - 1 && line === '') continue
      currentHunk.lines.push({
        type: 'ctx',
        oldNo: oldLine,
        newNo: newLine,
        text: body,
      })
      oldLine += 1
      newLine += 1
    }
  }

  return files.filter((f) => f.hunks.length > 0)
}

/**
 * Fallback builder from `{ path, oldText, newText }` when unified patch text is absent.
 */
export function buildSyntheticFileDiff(diffEntry) {
  if (!diffEntry || typeof diffEntry !== 'object') return null
  const file = String(diffEntry.path || 'Diff')
  const oldLines = diffEntry.oldText != null ? String(diffEntry.oldText).replace(/\r\n?/g, '\n').split('\n') : null
  const newLines = diffEntry.newText != null ? String(diffEntry.newText).replace(/\r\n?/g, '\n').split('\n') : null
  const lines = []
  let added = 0
  let removed = 0

  if (!oldLines && newLines) {
    newLines.forEach((text, idx) => {
      added += 1
      lines.push({ type: 'add', oldNo: '', newNo: idx + 1, text })
    })
    return {
      file,
      added,
      removed: 0,
      isPureAddOrDelete: true,
      hunks: [{ header: `@@ -0,0 +1,${newLines.length} @@ 新建文件`, lines }],
    }
  }
  if (oldLines && !newLines) {
    oldLines.forEach((text, idx) => {
      removed += 1
      lines.push({ type: 'del', oldNo: idx + 1, newNo: '', text })
    })
    return {
      file,
      added: 0,
      removed,
      isPureAddOrDelete: true,
      hunks: [{ header: `@@ -1,${oldLines.length} +0,0 @@ 删除文件`, lines }],
    }
  }
  if (oldLines && newLines) {
    const max = Math.max(oldLines.length, newLines.length)
    let prefix = 0
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
      lines.push({ type: 'ctx', oldNo: prefix + 1, newNo: prefix + 1, text: oldLines[prefix] })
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
    for (let i = prefix; i < oldLines.length - suffix; i += 1) {
      removed += 1
      lines.push({ type: 'del', oldNo: i + 1, newNo: '', text: oldLines[i] })
    }
    for (let i = prefix; i < newLines.length - suffix; i += 1) {
      added += 1
      lines.push({ type: 'add', oldNo: '', newNo: i + 1, text: newLines[i] })
    }
    for (let i = 0; i < suffix; i += 1) {
      const oi = oldLines.length - suffix + i
      const ni = newLines.length - suffix + i
      lines.push({ type: 'ctx', oldNo: oi + 1, newNo: ni + 1, text: newLines[ni] })
    }
    return {
      file,
      added,
      removed,
      isPureAddOrDelete: false,
      hunks: [{ header: `@@ -1,${Math.min(max, oldLines.length)} +1,${newLines.length} @@`, lines }],
    }
  }
  return null
}

/**
 * Collapse consecutive unchanged `ctx` runs longer than `keepEdges * 2 + minFold`
 * into expandable `{ type: 'fold', id, hiddenLines }` placeholders.
 */
export function foldContextRuns(lines, keepEdges = 3, minFold = 6) {
  const list = Array.isArray(lines) ? lines : []
  if (list.length === 0) return []
  const out = []
  let i = 0
  let foldSeq = 0
  while (i < list.length) {
    if (!list[i] || list[i].type !== 'ctx') {
      out.push(list[i])
      i += 1
      continue
    }
    let j = i
    while (j < list.length && list[j] && list[j].type === 'ctx') j += 1
    const runLen = j - i
    if (runLen >= keepEdges * 2 + minFold) {
      for (let k = i; k < i + keepEdges; k += 1) out.push(list[k])
      const hiddenLines = list.slice(i + keepEdges, j - keepEdges)
      foldSeq += 1
      out.push({
        type: 'fold',
        id: `fold-${foldSeq}-${i}`,
        hiddenLines,
      })
      for (let k = j - keepEdges; k < j; k += 1) out.push(list[k])
    } else {
      for (let k = i; k < j; k += 1) out.push(list[k])
    }
    i = j
  }
  return out
}

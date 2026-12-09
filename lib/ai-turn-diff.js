/**
 * Host-side per-turn changed-file unified diff resolver (Wave 1).
 *
 * 3-tier resolution strategy:
 * 1. Host `workspaceChanges` per-file patch method (`fileDiff` / `diff` / `patch`) if present;
 * 2. Deterministic unified diff assembled from the turn's `edit` / `write` tool calls;
 * 3. Read-only `git diff` fallback for files mutated by shell commands (`bash`/`pwsh`);
 * 4. Honest `{ available: false, fallbackToFile: true, reason }` on binary or missing diff.
 */
import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { extractGitDiff as defaultExtractGitDiff } from './prism-scanner.js'
import {
  computeUnifiedEditLines,
  parseApplyPatchSections,
  splitDiffLines as splitLines,
} from '../src/core/ai-text-diff.js'
import { createCompactionPruneTracker, isToolResultEvent } from '../src/core/ai-events.js'

const BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|pdf|zip|tar|gz|7z|rar|exe|dll|so|dylib|wasm|mp3|mp4|mov|avi|docx|xlsx|pptx|woff2?|ttf|otf)$/i
const GIT_DIFF_TIMEOUT_MS = 10000
const GIT_DIFF_MAX_BUFFER = 512 * 1024
const EVENTS_TIMEOUT_MS = 15000
const COMMIT_SHA_RE = /^[0-9a-f]{4,40}$/i

function toSlash(raw) {
  return String(raw == null ? '' : raw)
    .trim()
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
}

function isAbsoluteAny(p) {
  const s = toSlash(p)
  return s.startsWith('/') || /^[a-z]:\//i.test(s)
}

/**
 * Normalize a file path relative to `cwd` (forward slashes, no leading `./`).
 * Handles Windows drive paths and mixed separators deterministically.
 */
export function normalizeFilePathKey(filePath, cwd = '') {
  const raw = toSlash(filePath)
  if (!raw) return ''
  const cleanCwd = toSlash(cwd).replace(/\/+$/, '')
  if (cleanCwd && isAbsoluteAny(raw) && isAbsoluteAny(cleanCwd)) {
    const rawLower = raw.toLowerCase()
    const cwdLower = cleanCwd.toLowerCase()
    if (rawLower === cwdLower) return ''
    if (rawLower.startsWith(cwdLower + '/')) {
      return raw.slice(cleanCwd.length + 1).replace(/^\.\//, '')
    }
  }
  return raw.replace(/^\.\//, '')
}

function hasAbsoluteRoot(normKey) {
  return /^([a-z]:\/|\/\/)/i.test(normKey) || normKey.startsWith('/')
}

function sameFilePath(a, b, cwd) {
  const na = normalizeFilePathKey(a, cwd).toLowerCase()
  const nb = normalizeFilePathKey(b, cwd).toLowerCase()
  if (!na || !nb) return false
  if (na === nb) return true
  if (!cwd) {
    const absA = hasAbsoluteRoot(na)
    const absB = hasAbsoluteRoot(nb)
    if (absA !== absB) {
      if (absA && na.endsWith('/' + nb)) return true
      if (absB && nb.endsWith('/' + na)) return true
    }
  }
  return false
}

function parseArgs(raw) {
  if (!raw) return {}
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function buildEditHunk(oldStr, newStr, hunkIndex) {
  const diff = computeUnifiedEditLines(oldStr, newStr)
  const oldStart = diff.oldCount > 0 ? 1 : 0
  const newStart = diff.newCount > 0 ? 1 : 0
  const header = `@@ -${oldStart},${diff.oldCount} +${newStart},${diff.newCount} @@ edit #${hunkIndex + 1}`
  return {
    text: [header].concat(diff.lines).join('\n'),
    added: diff.added,
    removed: diff.removed,
  }
}

function extractApplyPatchHunks(patchText, filePath, cwd, hunkIndexBase) {
  const sections = parseApplyPatchSections(patchText)
  const hunks = []
  let added = 0
  let removed = 0
  let allNew = true
  let idx = hunkIndexBase
  for (const sec of sections) {
    if (!sameFilePath(sec.path, filePath, cwd)) continue
    if (sec.op !== 'Add') allNew = false
    const body = []
    let hasHeader = false
    for (const raw of sec.lines) {
      if (raw.startsWith('@@')) {
        hasHeader = true
        body.push(raw)
        continue
      }
      if (raw.startsWith('+') || raw.startsWith('-') || raw.startsWith(' ')) {
        body.push(raw)
      } else if (sec.op === 'Add' && raw !== '') {
        body.push('+' + raw)
      }
    }
    added += sec.added
    removed += sec.removed
    if (body.length > 0) {
      if (!hasHeader) {
        body.unshift(`@@ -1,${removed} +1,${added} @@ patch #${idx + 1}`)
      }
      hunks.push(body.join('\n'))
      idx += 1
    }
  }
  return hunks.length > 0 ? { hunks, added, removed, allNew } : null
}

/**
 * Deterministically build unified diff text for `filePath` from a turn's `edit`,
 * `write`, and `apply_patch` tool calls.
 */
export function buildUnifiedDiffFromToolCalls(toolCalls, filePath, cwd = '') {
  const list = Array.isArray(toolCalls) ? toolCalls : []
  const relPath = normalizeFilePathKey(filePath, cwd) || toSlash(filePath)
  if (!relPath) return null

  const matching = []
  for (const call of list) {
    if (!call || typeof call !== 'object') continue
    const rawName = String(call.name || '')
      .trim()
      .toLowerCase()
    const name = rawName === 'edit_file' ? 'edit' : rawName === 'write_file' ? 'write' : rawName
    if (name !== 'edit' && name !== 'write' && name !== 'apply_patch') continue
    const args = parseArgs(call.arguments)
    const callPath = String(args.path || args.file_path || args.filePath || '').trim()
    if (callPath && sameFilePath(callPath, filePath, cwd)) {
      matching.push({ name, args })
    } else if (name === 'apply_patch') {
      const patchText = String(args.patch || args.input || args.content || '')
      if (patchText) {
        const extracted = extractApplyPatchHunks(patchText, filePath, cwd, matching.length)
        if (extracted) matching.push({ name: 'apply_patch_hunks', extracted })
      }
    }
  }
  if (matching.length === 0) return null

  // If the last write created/replaced the entire file without subsequent edits,
  // or if there are sequential edits, assemble hunks cleanly in order.
  const hunks = []
  let added = 0
  let removed = 0
  let isNewFileOnly = true

  for (let i = 0; i < matching.length; i += 1) {
    const item = matching[i]
    if (item.name === 'apply_patch_hunks') {
      if (!item.extracted.allNew) isNewFileOnly = false
      added += item.extracted.added
      removed += item.extracted.removed
      for (const h of item.extracted.hunks) hunks.push(h)
      continue
    }
    if (item.name === 'write') {
      const content = String(item.args.content ?? item.args.text ?? '')
      const lines = splitLines(content)
      const body = lines.map((line) => '+' + line)
      added += lines.length
      hunks.push([`@@ -0,0 +1,${lines.length} @@ write #${i + 1}`].concat(body).join('\n'))
      continue
    }
    isNewFileOnly = false
    if (Array.isArray(item.args.edits) && item.args.edits.length > 0) {
      for (const sub of item.args.edits) {
        if (!sub || typeof sub !== 'object') continue
        const oldStr = String(sub.old_string ?? sub.oldText ?? sub.old ?? '')
        const newStr = String(sub.new_string ?? sub.newText ?? sub.new ?? '')
        const built = buildEditHunk(oldStr, newStr, hunks.length)
        added += built.added
        removed += built.removed
        hunks.push(built.text)
      }
      continue
    }
    const oldStr = String(item.args.old_string ?? item.args.oldText ?? item.args.old ?? '')
    const newStr = String(item.args.new_string ?? item.args.newText ?? item.args.new ?? '')
    const built = buildEditHunk(oldStr, newStr, i)
    added += built.added
    removed += built.removed
    hunks.push(built.text)
  }

  if (hunks.length === 0) return null
  const header = isNewFileOnly
    ? [`diff --git a/${relPath} b/${relPath}`, 'new file mode 100644', '--- /dev/null', `+++ b/${relPath}`]
    : [`diff --git a/${relPath} b/${relPath}`, `--- a/${relPath}`, `+++ b/${relPath}`]
  return {
    unifiedDiff: header.concat(hunks).join('\n'),
    added,
    removed,
  }
}

function collectFailedCallIds(records) {
  const failed = new Set()
  if (!Array.isArray(records) || records.length === 0) return failed
  const pruneTracker = createCompactionPruneTracker()
  for (const record of records) {
    const ev = eventOf(record)
    if (!ev) continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : null
    if (pruneTracker.shouldSkip(ev.type, data)) continue
    if (!isToolResultEvent(ev.type, data)) continue
    const msg = data && data.message && typeof data.message === 'object' ? data.message : null
    const callId = String(
      (msg && (msg.toolCallId || (msg.source && msg.source.callId))) ||
        (data && (data.callId || data.toolCallId)) ||
        '',
    ).trim()
    if (!callId) continue
    const errObj =
      (data && data.error && typeof data.error === 'object' ? data.error : null) ||
      (msg && msg.error && typeof msg.error === 'object' ? msg.error : null)
    const status = String((data && data.status) || '')
      .trim()
      .toLowerCase()
    if (
      (msg && msg.isError === true) ||
      (data && data.isError === true) ||
      (errObj && errObj.code === 'interrupted') ||
      status === 'error' ||
      status === 'stopped'
    ) {
      failed.add(callId)
    }
  }
  return failed
}

const SHELL_MUTATION_TOOL_NAMES = Object.freeze({
  bash: 1,
  pwsh: 1,
  powershell: 1,
  shell: 1,
  run_command: 1,
})

function classifyFileToolMutation(tc, filePath, cwd, relPathLower, baseLower) {
  const name = String(tc.name || '')
    .trim()
    .toLowerCase()
  const args = parseArgs(tc.arguments)
  if (name === 'edit' || name === 'edit_file' || name === 'write' || name === 'write_file') {
    const callPath = String(args.path || args.file_path || args.filePath || '').trim()
    if (callPath && sameFilePath(callPath, filePath, cwd)) {
      return { kind: name.startsWith('write') ? 'write' : 'edit', args }
    }
    return null
  }
  if (name === 'apply_patch') {
    const patchText = String(args.patch || args.input || args.content || '')
    if (patchText && extractApplyPatchHunks(patchText, filePath, cwd, 0)) {
      return { kind: 'apply_patch', args }
    }
    return null
  }
  if (SHELL_MUTATION_TOOL_NAMES[name]) {
    const cmd = String(args.command || args.CommandLine || args.cmd || '').toLowerCase()
    if (cmd && (cmd.includes(relPathLower) || (baseLower && cmd.includes(baseLower)))) {
      return { kind: 'shell', args }
    }
  }
  return null
}

function hasNonEmptyToolArgs(raw) {
  if (!raw) return false
  if (typeof raw === 'string') return raw.trim().length > 2
  if (typeof raw === 'object' && !Array.isArray(raw)) return Object.keys(raw).length > 0
  return false
}

function extractRangeToolCalls(records, startSeq, endSeq, turns, filePath, cwd) {
  if (!Array.isArray(records) || records.length === 0) {
    return { matchingCalls: [], callsByTurn: new Map(), touchedTurns: [], hasShellMutation: false }
  }
  const relPath = normalizeFilePathKey(filePath, cwd) || toSlash(filePath)
  const relPathLower = relPath.toLowerCase()
  const baseLower = path.basename(relPath).toLowerCase()
  const turnSet =
    Array.isArray(turns) && turns.length > 0 ? new Set(turns.map((n) => Math.floor(Number(n) || 0))) : null
  const failedCallIds = collectFailedCallIds(records)
  const seenCallById = new Map()
  const matchingCalls = []
  const callsByTurn = new Map()
  const touchedSet = new Set()
  let hasShellMutation = false
  let hasLaterTurnMutation = false
  let currentTurn = 0
  const pruneTracker = createCompactionPruneTracker()
  const maxTargetTurn = turnSet ? Math.max(...Array.from(turnSet)) : 0

  for (const record of records) {
    const ev = eventOf(record)
    if (!ev) continue
    const evSeq = Number(ev.seq ?? record.seq) || 0
    const data = ev.data && typeof ev.data === 'object' ? ev.data : null
    if (pruneTracker.shouldSkip(ev.type, data)) continue
    if (isToolResultEvent(ev.type, data)) continue
    if (ev.type === 'user/message') {
      currentTurn = 0
      continue
    }
    if (ev.type === 'turn/start') {
      const startTurn = Number((data && data.turn) ?? ev.turn ?? record.turn) || 0
      if (startTurn > 0) currentTurn = startTurn
      continue
    }
    const evTurn = Number(ev.turn ?? (data && data.turn) ?? record.turn) || 0
    if (evTurn > 0) currentTurn = evTurn
    const effectiveTurn = evTurn || currentTurn

    // v2 phases anchor `[startSeq, endSeq]` across opening trigger through closing event (matching
    // even when canonical phase turns split a single Host `data.turn`). Preserve v1 fallback where
    // `startSeq` was startTurn's reply seq (> startTurn's tool/call seq) via `turnSet`.
    const hasSeqBounds = startSeq > 0 && endSeq >= startSeq
    const strictlyInSeq = hasSeqBounds && evSeq > 0 && evSeq >= startSeq && evSeq <= endSeq
    const isLater = endSeq > 0 && evSeq > 0 ? evSeq > endSeq : maxTargetTurn > 0 && effectiveTurn > maxTargetTurn
    const inRange = strictlyInSeq
      ? true
      : (!turnSet || (effectiveTurn > 0 && turnSet.has(effectiveTurn))) &&
        (turnSet
          ? endSeq <= 0 || evSeq === 0 || evSeq <= endSeq
          : (startSeq <= 0 || evSeq === 0 || evSeq >= startSeq) && (endSeq <= 0 || evSeq === 0 || evSeq <= endSeq))

    const isAssistantMsg =
      ev.type === 'assistant/message' || (data && data.message && data.message.role === 'assistant')
    const rawToolCalls = []
    if (isAssistantMsg && data) {
      const msg = data.message && typeof data.message === 'object' ? data.message : data
      const parts = Array.isArray(msg.content) ? msg.content : []
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue
        if (part.type === 'tool-call' || part.type === 'tool_use') {
          rawToolCalls.push({
            callId: String(part.id || part.callId || part.toolCallId || '').trim(),
            name: part.name || part.toolName || '',
            arguments: part.arguments ?? part.input,
          })
        }
      }
    } else if (ev.type === 'tool/call' && data) {
      rawToolCalls.push({
        callId: String(data.callId || data.id || data.toolCallId || '').trim(),
        name: data.name || data.toolName || '',
        arguments: data.arguments ?? data.input,
      })
    }

    if (isLater) {
      for (const tc of rawToolCalls) {
        if (tc.callId && failedCallIds.has(tc.callId)) continue
        if (classifyFileToolMutation(tc, filePath, cwd, relPathLower, baseLower)) {
          hasLaterTurnMutation = true
        }
      }
      continue
    }

    if (!inRange) continue

    for (const tc of rawToolCalls) {
      if (tc.callId && failedCallIds.has(tc.callId)) continue
      if (tc.callId && seenCallById.has(tc.callId)) {
        const prevItem = seenCallById.get(tc.callId)
        if (prevItem && !hasNonEmptyToolArgs(prevItem.arguments) && hasNonEmptyToolArgs(tc.arguments)) {
          prevItem.arguments = parseArgs(tc.arguments)
        }
        continue
      }
      const match = classifyFileToolMutation(tc, filePath, cwd, relPathLower, baseLower)
      if (!match) continue
      if (match.kind === 'shell') {
        if (tc.callId) seenCallById.set(tc.callId, null)
        hasShellMutation = true
        if (effectiveTurn > 0) touchedSet.add(effectiveTurn)
        continue
      }
      const item = { name: match.kind, arguments: match.args, turn: effectiveTurn }
      if (tc.callId) seenCallById.set(tc.callId, item)
      matchingCalls.push(item)
      if (effectiveTurn > 0) {
        touchedSet.add(effectiveTurn)
        if (!callsByTurn.has(effectiveTurn)) callsByTurn.set(effectiveTurn, [])
        callsByTurn.get(effectiveTurn).push(item)
      }
    }
  }

  return {
    matchingCalls,
    callsByTurn,
    touchedTurns: Array.from(touchedSet).sort((a, b) => a - b),
    hasShellMutation,
    hasLaterTurnMutation,
  }
}

function replayCumulativeToolDiff(matchingCalls, hasShellMutation, filePath, cwd = '') {
  if (hasShellMutation || !Array.isArray(matchingCalls) || matchingCalls.length === 0) {
    return { lossless: false }
  }
  const relPath = normalizeFilePathKey(filePath, cwd) || toSlash(filePath)
  if (!relPath) return { lossless: false }

  // Flatten edits from write / edit calls; apply_patch cannot be losslessly replayed without full file snapshot.
  const ops = []
  for (const call of matchingCalls) {
    if (call.name === 'apply_patch') return { lossless: false }
    const args = parseArgs(call.arguments)
    if (call.name === 'write') {
      ops.push({ kind: 'write', content: String(args.content ?? args.text ?? '') })
    } else if (call.name === 'edit') {
      if (Array.isArray(args.edits) && args.edits.length > 0) {
        for (const sub of args.edits) {
          if (!sub || typeof sub !== 'object') continue
          ops.push({
            kind: 'edit',
            oldStr: String(sub.old_string ?? sub.oldText ?? sub.old ?? ''),
            newStr: String(sub.new_string ?? sub.newText ?? sub.new ?? ''),
          })
        }
      } else {
        ops.push({
          kind: 'edit',
          oldStr: String(args.old_string ?? args.oldText ?? args.old ?? ''),
          newStr: String(args.new_string ?? args.newText ?? args.new ?? ''),
        })
      }
    }
  }
  if (ops.length === 0) return { lossless: false }

  if (ops[0].kind === 'write') {
    const MAX_REPLAY_CHARS = 512 * 1024
    let cur = ops[0].content
    if (cur.length > MAX_REPLAY_CHARS) return { lossless: false }
    for (let i = 1; i < ops.length; i += 1) {
      const op = ops[i]
      if (op.kind === 'write') {
        if (op.content.length > MAX_REPLAY_CHARS) return { lossless: false }
        cur = op.content
      } else {
        if (!op.oldStr || !cur.includes(op.oldStr)) return { lossless: false }
        cur = cur.replace(op.oldStr, () => op.newStr)
        if (cur.length > MAX_REPLAY_CHARS) return { lossless: false }
      }
    }
    const lines = splitLines(cur)
    const header = [`diff --git a/${relPath} b/${relPath}`, 'new file mode 100644', '--- /dev/null', `+++ b/${relPath}`]
    const hunk = [`@@ -0,0 +1,${lines.length} @@ cumulative`].concat(lines.map((l) => '+' + l)).join('\n')
    return { lossless: true, unifiedDiff: header.concat([hunk]).join('\n'), added: lines.length, removed: 0 }
  }

  // All edits (chained from earliest baseline snippet):
  if (ops.every((o) => o.kind === 'edit')) {
    const baseline = ops[0].oldStr
    let cur = ops[0].newStr
    for (let i = 1; i < ops.length; i += 1) {
      const op = ops[i]
      if (!op.oldStr || !cur.includes(op.oldStr)) return { lossless: false }
      cur = cur.replace(op.oldStr, () => op.newStr)
    }
    const built = buildEditHunk(baseline, cur, 0)
    const header = [`diff --git a/${relPath} b/${relPath}`, `--- a/${relPath}`, `+++ b/${relPath}`]
    return {
      lossless: true,
      unifiedDiff: header.concat([built.text]).join('\n'),
      added: built.added,
      removed: built.removed,
    }
  }

  return { lossless: false }
}

function eventOf(record) {
  if (!record || typeof record !== 'object') return null
  return record.event && typeof record.event === 'object' ? record.event : record
}

function extractTurnToolCalls(records, targetTurn, targetSeq) {
  if (!Array.isArray(records) || records.length === 0) return []
  const calls = []
  const failedCallIds = collectFailedCallIds(records)
  const seenCallById = new Map()
  let inferredTurn = Number(targetTurn) > 0 ? Math.floor(Number(targetTurn)) : 0
  if (!inferredTurn && Number(targetSeq) > 0) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const ev = eventOf(records[i])
      const evSeq = Number((ev && ev.seq) ?? records[i].seq) || 0
      const evTurn = Number((ev && ev.turn) ?? (ev && ev.data && ev.data.turn) ?? records[i].turn) || 0
      if (evSeq > 0 && evSeq <= targetSeq && evTurn > 0) {
        inferredTurn = evTurn
        break
      }
    }
  }

  const pushUniqueCall = (callId, name, args) => {
    if (callId && failedCallIds.has(callId)) return
    if (callId && seenCallById.has(callId)) {
      const prev = seenCallById.get(callId)
      if (prev && !hasNonEmptyToolArgs(prev.arguments) && hasNonEmptyToolArgs(args)) {
        prev.arguments = args
      }
      return
    }
    const item = { name, arguments: args }
    if (callId) seenCallById.set(callId, item)
    calls.push(item)
  }

  // Track turn boundaries across records so tool/call events without an explicit
  // `turn` field never bleed from earlier turns into the target turn's diff.
  let currentTurn = 0
  const pruneTracker = createCompactionPruneTracker()
  for (const record of records) {
    const ev = eventOf(record)
    if (!ev) continue
    const evSeq = Number(ev.seq ?? record.seq) || 0
    if (Number(targetSeq) > 0 && evSeq > Number(targetSeq)) continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : null
    if (pruneTracker.shouldSkip(ev.type, data)) continue
    if (isToolResultEvent(ev.type, data)) continue
    if (ev.type === 'user/message') {
      currentTurn = 0
      continue
    }
    if (ev.type === 'turn/start') {
      const startTurn = Number((data && data.turn) ?? ev.turn ?? record.turn) || 0
      if (startTurn > 0) currentTurn = startTurn
      continue
    }
    const evTurn = Number(ev.turn ?? (data && data.turn) ?? record.turn) || 0
    if (evTurn > 0) currentTurn = evTurn
    const effectiveTurn = evTurn || currentTurn
    if (inferredTurn > 0 && effectiveTurn !== inferredTurn) continue

    const isAssistantMsg =
      ev.type === 'assistant/message' || (data && data.message && data.message.role === 'assistant')
    if (isAssistantMsg && data) {
      const msg = data.message && typeof data.message === 'object' ? data.message : data
      const blocks = Array.isArray(msg.content) ? msg.content : []
      for (const block of blocks) {
        if (!block || (block.type !== 'tool-call' && block.type !== 'tool_use')) continue
        pushUniqueCall(
          String(block.id || block.callId || block.toolCallId || '').trim(),
          block.name || block.toolName || '',
          block.arguments ?? block.input ?? '',
        )
      }
    } else if (ev.type === 'tool/call' && data) {
      pushUniqueCall(
        String(data.callId || data.id || data.toolCallId || '').trim(),
        data.name || data.toolName || '',
        data.arguments ?? data.input ?? '',
      )
    }
  }
  return calls
}

function defaultExecGit(cwd, args) {
  return new Promise((resolve) => {
    if (!cwd) return resolve({ ok: false, stdout: '' })
    execFile(
      'git',
      [
        '-c',
        'core.quotepath=false',
        '-c',
        'diff.external=',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.pager=cat',
        '-C',
        cwd,
      ].concat(args),
      { timeout: GIT_DIFF_TIMEOUT_MS, maxBuffer: GIT_DIFF_MAX_BUFFER, windowsHide: true },
      (error, stdout) => {
        if (error) return resolve({ ok: false, stdout: '' })
        resolve({ ok: true, stdout: String(stdout || '') })
      },
    )
  })
}

async function defaultExecGitLastCommit({ cwd, relPath, pathScope }) {
  if (!cwd || !relPath) return ''
  const top = await defaultExecGit(cwd, ['rev-parse', '--show-toplevel'])
  const gitRoot = top.ok ? top.stdout.trim() : ''
  const effectiveCwd = gitRoot || cwd
  let targetArg = relPath
  if (gitRoot && pathScope !== 'repo') {
    const relFromRoot = toSlash(path.relative(gitRoot, path.resolve(cwd, relPath)))
    if (relFromRoot && !relFromRoot.startsWith('..')) {
      targetArg = relFromRoot
    }
  }
  const logRes = await defaultExecGit(effectiveCwd, ['log', '-n', '1', '--format=%H', '--', targetArg])
  const sha = logRes.ok ? logRes.stdout.trim().split(/\r?\n/)[0].trim() : ''
  if (sha && COMMIT_SHA_RE.test(sha)) return sha
  if (targetArg !== relPath) {
    const retry = await defaultExecGit(effectiveCwd, ['log', '-n', '1', '--format=%H', '--', relPath])
    const retrySha = retry.ok ? retry.stdout.trim().split(/\r?\n/)[0].trim() : ''
    if (retrySha && COMMIT_SHA_RE.test(retrySha)) return retrySha
  }
  return ''
}

async function pathExists(filePath) {
  try {
    await fsp.lstat(filePath)
    return true
  } catch {
    return false
  }
}

function isSafeRelTarget(rawFilePath, relPath) {
  const raw = String(rawFilePath || '').trim()
  const rel = String(relPath || '').trim()
  if (!rel) return false
  if (/[\x00-\x1f\x7f]/.test(raw) || /[\x00-\x1f\x7f]/.test(rel)) return false
  if (/^[/\\]{2}/.test(raw) || /^file:/i.test(raw)) return false
  if (/^[a-z]:(?![\\/])/i.test(raw) || /^[a-z]:/i.test(rel)) return false
  if (isAbsoluteAny(rel)) return false
  if (rel.startsWith('-')) return false
  const parts = toSlash(rel).split('/')
  if (parts.some((seg) => seg === '..')) return false
  return true
}

function isContainedInDir(baseDir, candidateAbs) {
  const base = path.resolve(String(baseDir || ''))
  const target = path.resolve(String(candidateAbs || ''))
  const rel = path.relative(base, target)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

async function resolveGitPathScope(rootPath, relPath, explicitScope, options = {}) {
  const allowRepo = options.allowRepo !== false
  if (!rootPath || !relPath) {
    return { pathScope: allowRepo && explicitScope === 'repo' ? 'repo' : '', gitRoot: rootPath || '' }
  }
  const top = await defaultExecGit(rootPath, ['rev-parse', '--show-toplevel'])
  const gitRoot = top.ok && top.stdout.trim() ? top.stdout.trim() : rootPath
  if (!allowRepo) return { pathScope: '', gitRoot }
  if (explicitScope === 'repo') return { pathScope: 'repo', gitRoot }
  if (explicitScope === 'cwd') return { pathScope: '', gitRoot }
  const underCwd = path.resolve(rootPath, relPath)
  if (isContainedInDir(rootPath, underCwd) && (await pathExists(underCwd))) {
    return { pathScope: '', gitRoot }
  }
  const underGit = path.resolve(gitRoot, relPath)
  if (gitRoot && isContainedInDir(gitRoot, underGit) && (await pathExists(underGit))) {
    return { pathScope: 'repo', gitRoot }
  }
  return { pathScope: '', gitRoot }
}

export function createAiTurnDiffService(deps = {}) {
  const getWorkspaceChanges =
    typeof deps.workspaceChanges === 'function' ? deps.workspaceChanges : () => deps.workspaceChanges || null
  const getSessionController =
    typeof deps.sessionController === 'function' ? deps.sessionController : () => deps.sessionController || null
  const customExecGitDiff = typeof deps.execGitDiff === 'function' ? deps.execGitDiff : null
  const runExtractGitDiff = typeof deps.extractGitDiff === 'function' ? deps.extractGitDiff : defaultExtractGitDiff
  const runGitLastCommit =
    typeof deps.execGitLastCommit === 'function' ? deps.execGitLastCommit : defaultExecGitLastCommit
  const customExecGit = typeof deps.execGit === 'function' ? deps.execGit : undefined

  async function probeHostPatch(sessionId, seq, filePath, relPath) {
    const changes = getWorkspaceChanges()
    if (!changes || typeof changes !== 'object') return ''
    for (const method of ['fileDiff', 'diff', 'patch']) {
      if (typeof changes[method] !== 'function') continue
      try {
        const res = await changes[method](sessionId, seq, filePath)
        const text =
          typeof res === 'string'
            ? res
            : res && typeof res.unifiedDiff === 'string'
              ? res.unifiedDiff
              : res && typeof res.patch === 'string'
                ? res.patch
                : res && typeof res.diff === 'string'
                  ? res.diff
                  : ''
        if (text && text.trim()) return text
        if (relPath && relPath !== filePath) {
          const retry = await changes[method](sessionId, seq, relPath)
          const retryText =
            typeof retry === 'string'
              ? retry
              : retry && typeof retry.unifiedDiff === 'string'
                ? retry.unifiedDiff
                : retry && typeof retry.patch === 'string'
                  ? retry.patch
                  : ''
          if (retryText && retryText.trim()) return retryText
        }
      } catch {
        /* continue to next tier */
      }
    }
    return ''
  }

  function buildBinaryFallback({ displayPath, relPath, rootPath }) {
    return {
      ok: true,
      available: false,
      source: 'none',
      binary: true,
      fallbackToFile: true,
      path: displayPath,
      relPath,
      rootPath,
      reason: '二进制文件不支持文本 Diff，已切换完整文件预览',
    }
  }

  // Mode A: Prism Gazette-style commit (or chapter commit-range) manifest overview.
  async function resolveCommitRangeManifest({ rootPath, cleanCommit, cleanFromCommit, cleanToCommit, hasCommitRange }) {
    if (!rootPath) {
      return {
        ok: false,
        available: false,
        source: 'git-commit-manifest',
        mode: 'manifest',
        commit: hasCommitRange ? cleanToCommit : cleanCommit,
        fromCommit: hasCommitRange ? cleanFromCommit : '',
        toCommit: hasCommitRange ? cleanToCommit : '',
        files: [],
        totalFileCount: 0,
        error: '缺少工作目录，无法读取提交差异',
      }
    }
    const res = await runExtractGitDiff({
      rootPath,
      commit: hasCommitRange ? '' : cleanCommit,
      fromCommit: hasCommitRange ? cleanFromCommit : '',
      toCommit: hasCommitRange ? cleanToCommit : '',
      mode: 'manifest',
      execGit: customExecGit,
    })
    if (!res || !res.ok) {
      return {
        ok: false,
        available: false,
        source: 'git-commit-manifest',
        mode: 'manifest',
        commit: hasCommitRange ? cleanToCommit : cleanCommit,
        fromCommit: hasCommitRange ? cleanFromCommit : '',
        toCommit: hasCommitRange ? cleanToCommit : '',
        files: [],
        totalFileCount: 0,
        error: (res && res.error) || '读取提交差异失败',
      }
    }
    const files = Array.isArray(res.files) ? res.files : []
    return {
      ok: true,
      available: true,
      source: 'git-commit-manifest',
      mode: 'manifest',
      path:
        res.path ||
        (hasCommitRange ? `${cleanFromCommit.slice(0, 7)}..${cleanToCommit.slice(0, 7)}` : cleanCommit.slice(0, 7)),
      commit: res.commit || (hasCommitRange ? cleanToCommit : cleanCommit),
      fromCommit: res.fromCommit || (hasCommitRange ? cleanFromCommit : ''),
      toCommit: res.toCommit || (hasCommitRange ? cleanToCommit : ''),
      gitRoot: res.gitRoot || rootPath,
      rootPath,
      pathScope: res.pathScope || 'repo',
      files,
      totalFileCount: Number(res.totalFileCount) || files.length,
      truncated: Boolean(res.truncated),
      error: '',
    }
  }

  // Mode B: Explicit commit (or commit-range) single-file patch (lazy load inside Commit Manifest Diff).
  async function resolveSingleCommitDiff({
    rootPath,
    relPath,
    displayPath,
    explicitPathScope,
    cleanCommit,
    cleanFromCommit,
    cleanToCommit,
    hasCommitRange,
  }) {
    const scopeInfo = await resolveGitPathScope(rootPath, relPath, explicitPathScope || 'repo')
    const res = await runExtractGitDiff({
      rootPath,
      relPath,
      commit: hasCommitRange ? '' : cleanCommit,
      fromCommit: hasCommitRange ? cleanFromCommit : '',
      toCommit: hasCommitRange ? cleanToCommit : '',
      mode: 'patch',
      pathScope: scopeInfo.pathScope || 'repo',
      execGit: customExecGit,
    })
    if (!res || !res.ok) {
      return {
        ok: false,
        available: false,
        source: 'git-commit',
        mode: 'patch',
        fallbackToFile: true,
        path: displayPath,
        relPath,
        rootPath,
        commit: hasCommitRange ? cleanToCommit : cleanCommit,
        fromCommit: hasCommitRange ? cleanFromCommit : '',
        toCommit: hasCommitRange ? cleanToCommit : '',
        error: (res && res.error) || '读取单文件提交 Diff 失败',
      }
    }
    return {
      ok: true,
      available: Boolean(res.unifiedDiff || res.binary),
      source: 'git-commit',
      mode: 'patch',
      path: res.path || displayPath,
      relPath: res.path || relPath,
      rootPath,
      gitRoot: res.gitRoot || scopeInfo.gitRoot || rootPath,
      pathScope: scopeInfo.pathScope || 'repo',
      commit: res.commit || (hasCommitRange ? cleanToCommit : cleanCommit),
      fromCommit: res.fromCommit || (hasCommitRange ? cleanFromCommit : ''),
      toCommit: res.toCommit || (hasCommitRange ? cleanToCommit : ''),
      unifiedDiff: res.unifiedDiff || '',
      binary: Boolean(res.binary),
      isPureAddOrDelete: Boolean(res.isPureAddOrDelete),
      truncated: Boolean(res.truncated),
      fallbackToFile: !(res.unifiedDiff && res.unifiedDiff.trim()),
      error: '',
    }
  }

  // Range mode (Wave 1.5 Chapter Cumulative Diff):
  // Priority 1: Lossless cross-turn tool replay;
  // Priority 2: Read-only git diff net difference;
  // Priority 3: Graceful fallback to latest touching turn with `scope: 'latest-turn-fallback'` + `touchedTurns[]`.
  async function resolveChapterRangeDiff({
    sessionId,
    startSeq,
    endSeq,
    turns,
    rawFilePath,
    relPath,
    displayPath,
    rootPath,
    explicitPathScope,
  }) {
    let rangeInfo = {
      matchingCalls: [],
      callsByTurn: new Map(),
      touchedTurns: [],
      hasShellMutation: false,
      hasLaterTurnMutation: false,
    }
    const rangeController = getSessionController()
    if (sessionId && rangeController && typeof rangeController.events === 'function') {
      const evAbort = new AbortController()
      const evTimer = setTimeout(() => evAbort.abort(), EVENTS_TIMEOUT_MS)
      try {
        const allRecords = []
        const seenSeqs = new Set()
        let beforeSeq = undefined
        const maxPages = 12
        const minTargetTurn =
          Array.isArray(turns) && turns.length > 0
            ? Math.min(...turns.map((n) => Math.floor(Number(n) || 0)).filter((n) => n > 0))
            : 0

        for (let page = 0; page < maxPages; page += 1) {
          if (evAbort.signal.aborted) break
          const req = {
            address: { kind: 'session', sessionId },
            maxMessages: 400,
          }
          if (beforeSeq !== undefined) req.beforeSeq = beforeSeq
          const res = await rangeController.events(req, evAbort.signal)
          const pageRecords = Array.isArray(res && res.records) ? res.records : []
          if (pageRecords.length === 0) break
          let minSeq = Infinity
          let minPageTurn = Infinity
          for (const rec of pageRecords) {
            const s = Math.max(0, Math.floor(Number((rec && (rec.seq ?? (rec.event && rec.event.seq))) || 0)))
            const evObj = eventOf(rec)
            const t = Number((evObj && (evObj.turn ?? (evObj.data && evObj.data.turn))) ?? rec.turn) || 0
            if (s > 0 && s < minSeq) minSeq = s
            if (t > 0 && t < minPageTurn) minPageTurn = t
            if (s > 0 && seenSeqs.has(s)) continue
            if (s > 0) seenSeqs.add(s)
            allRecords.push(rec)
          }
          const reachedStart =
            (startSeq > 0 && Number.isFinite(minSeq) && minSeq <= startSeq) ||
            (minTargetTurn > 0 && Number.isFinite(minPageTurn) && minPageTurn < minTargetTurn)
          const hasMore = Boolean(res && res.hasMore)
          if (
            !hasMore ||
            reachedStart ||
            !Number.isFinite(minSeq) ||
            minSeq <= 1 ||
            (beforeSeq !== undefined && minSeq >= beforeSeq)
          ) {
            break
          }
          beforeSeq = minSeq
        }
        allRecords.sort((a, b) => {
          const sa = Number((a && (a.seq ?? (a.event && a.event.seq))) || 0)
          const sb = Number((b && (b.seq ?? (b.event && b.event.seq))) || 0)
          return sa - sb
        })
        rangeInfo = extractRangeToolCalls(allRecords, startSeq, endSeq, turns, rawFilePath, rootPath)
      } catch {
        /* fall through */
      } finally {
        clearTimeout(evTimer)
      }
    }

    const replayed = replayCumulativeToolDiff(
      rangeInfo.matchingCalls,
      rangeInfo.hasShellMutation,
      rawFilePath,
      rootPath,
    )
    if (replayed.lossless && replayed.unifiedDiff) {
      return {
        ok: true,
        available: true,
        source: 'tool-cumulative',
        scope: 'chapter-cumulative',
        touchedTurns: rangeInfo.touchedTurns,
        unifiedDiff: replayed.unifiedDiff,
        added: replayed.added,
        removed: replayed.removed,
        path: displayPath,
        relPath,
        rootPath,
      }
    }

    // Priority 2: Read-only git net diff (ONLY when no later turn outside this chapter mutated the same file!)
    if (rootPath && relPath && !rangeInfo.hasLaterTurnMutation) {
      if (customExecGitDiff) {
        try {
          const gitRes = await customExecGitDiff({ cwd: rootPath, relPath, filePath: rawFilePath })
          if (gitRes && gitRes.ok && typeof gitRes.stdout === 'string' && gitRes.stdout.trim()) {
            return {
              ok: true,
              available: true,
              source: 'git-diff',
              scope: 'chapter-cumulative',
              touchedTurns: rangeInfo.touchedTurns,
              unifiedDiff: gitRes.stdout,
              path: displayPath,
              relPath,
              rootPath,
            }
          }
        } catch {
          /* fall through */
        }
      } else {
        try {
          const scopeInfo = await resolveGitPathScope(rootPath, relPath, explicitPathScope, { allowRepo: false })
          const gitRes = await runExtractGitDiff({
            rootPath,
            relPath,
            mode: 'patch',
            pathScope: scopeInfo.pathScope,
            execGit: customExecGit,
          })
          if (gitRes && gitRes.ok && typeof gitRes.unifiedDiff === 'string' && gitRes.unifiedDiff.trim()) {
            return {
              ok: true,
              available: true,
              source: 'git-diff',
              scope: 'chapter-cumulative',
              touchedTurns: rangeInfo.touchedTurns,
              unifiedDiff: gitRes.unifiedDiff,
              path: displayPath,
              relPath,
              rootPath,
            }
          }
        } catch {
          /* fall through */
        }
      }
    }

    // Priority 3: Graceful fallback to latest touching turn's tool hunks
    const lastTurnWithCalls = Array.from(rangeInfo.callsByTurn.keys())
      .sort((a, b) => a - b)
      .pop()
    if (lastTurnWithCalls !== undefined) {
      const lastCalls = rangeInfo.callsByTurn.get(lastTurnWithCalls) || []
      const built = buildUnifiedDiffFromToolCalls(lastCalls, rawFilePath, rootPath)
      if (built && built.unifiedDiff) {
        return {
          ok: true,
          available: true,
          source: 'tool-hunks',
          scope: 'latest-turn-fallback',
          touchedTurns: rangeInfo.touchedTurns,
          unifiedDiff: built.unifiedDiff,
          added: built.added,
          removed: built.removed,
          path: displayPath,
          relPath,
          rootPath,
        }
      }
    }

    return {
      ok: true,
      available: false,
      source: 'none',
      scope: 'latest-turn-fallback',
      touchedTurns: rangeInfo.touchedTurns,
      fallbackToFile: true,
      path: displayPath,
      relPath,
      rootPath,
      reason: '无法合成该章跨轮文本差异，已切换为完整文件预览',
    }
  }

  // Single-turn 3-tier resolution: host patch -> tool-call replay/hunks -> git diff / commit fallback.
  async function resolveSingleTurnDiff({
    sessionId,
    seq,
    turn,
    rawFilePath,
    relPath,
    displayPath,
    rootPath,
    cleanCommit,
    explicitPathScope,
  }) {
    // Tier 1: host workspaceChanges per-file patch.
    if (sessionId && seq > 0) {
      const hostPatch = await probeHostPatch(sessionId, seq, rawFilePath, relPath)
      if (hostPatch) {
        return {
          ok: true,
          available: true,
          source: 'host-patch',
          unifiedDiff: hostPatch,
          path: displayPath,
          relPath,
          rootPath,
        }
      }
    }

    // Tier 2: reconstruct unified diff from turn's edit / write / apply_patch tool calls.
    // Cordis Remote requires an AbortSignal as the 2nd argument to `controller.events`.
    const controller = getSessionController()
    if (sessionId && controller && typeof controller.events === 'function') {
      const evAbort = new AbortController()
      const evTimer = setTimeout(() => evAbort.abort(), EVENTS_TIMEOUT_MS)
      try {
        const res = await controller.events(
          {
            address: { kind: 'session', sessionId },
            throughSeq: seq > 0 ? seq : undefined,
            maxMessages: 200,
          },
          evAbort.signal,
        )
        const records = Array.isArray(res && res.records) ? res.records : []
        const calls = extractTurnToolCalls(records, turn, seq)
        let hasApplyPatchForTarget = false
        const matchingForReplay = calls
          .map((c) => {
            const rawN = String((c && c.name) || '')
              .trim()
              .toLowerCase()
            const normN = rawN === 'edit_file' ? 'edit' : rawN === 'write_file' ? 'write' : rawN
            const args = parseArgs(c.arguments)
            if (normN === 'apply_patch') {
              const patchText = String(args.patch || args.input || args.content || '')
              const cp = String(args.path || args.file_path || args.filePath || '').trim()
              if (
                (cp && sameFilePath(cp, rawFilePath, rootPath)) ||
                (patchText && extractApplyPatchHunks(patchText, rawFilePath, rootPath, 0))
              ) {
                hasApplyPatchForTarget = true
              }
              return null
            }
            if (normN !== 'edit' && normN !== 'write') return null
            const cp = String(args.path || args.file_path || args.filePath || '').trim()
            return cp && sameFilePath(cp, rawFilePath, rootPath) ? { name: normN, arguments: args } : null
          })
          .filter(Boolean)
        if (!hasApplyPatchForTarget && matchingForReplay.length >= 2) {
          const replayed = replayCumulativeToolDiff(matchingForReplay, false, rawFilePath, rootPath)
          if (replayed.lossless && replayed.unifiedDiff) {
            return {
              ok: true,
              available: true,
              source: 'tool-hunks',
              unifiedDiff: replayed.unifiedDiff,
              added: replayed.added,
              removed: replayed.removed,
              path: displayPath,
              relPath,
              rootPath,
            }
          }
        }
        const built = buildUnifiedDiffFromToolCalls(calls, rawFilePath, rootPath)
        if (built && built.unifiedDiff) {
          return {
            ok: true,
            available: true,
            source: 'tool-hunks',
            unifiedDiff: built.unifiedDiff,
            added: built.added,
            removed: built.removed,
            path: displayPath,
            relPath,
            rootPath,
          }
        }
      } catch {
        /* fall through to Tier 3 */
      } finally {
        clearTimeout(evTimer)
      }
    }

    // Tier 3: Prism Gazette-grade git diff (staged + unstaged + new/deleted + clean-tree commit fallback).
    if (rootPath && relPath) {
      if (customExecGitDiff) {
        try {
          const gitRes = await customExecGitDiff({ cwd: rootPath, relPath, filePath: rawFilePath })
          if (gitRes && gitRes.ok && typeof gitRes.stdout === 'string' && gitRes.stdout.trim()) {
            if (/^Binary files .* differ/m.test(gitRes.stdout)) {
              return buildBinaryFallback({ displayPath, relPath, rootPath })
            }
            return {
              ok: true,
              available: true,
              source: 'git-diff',
              unifiedDiff: gitRes.stdout,
              path: displayPath,
              relPath,
              rootPath,
            }
          }
        } catch {
          /* fall through */
        }
      } else {
        try {
          const scopeInfo = await resolveGitPathScope(rootPath, relPath, explicitPathScope, { allowRepo: false })
          const effectivePathScope = scopeInfo.pathScope
          const resolvedGitRoot = scopeInfo.gitRoot || rootPath
          const gitRes = await runExtractGitDiff({
            rootPath,
            relPath,
            mode: 'patch',
            pathScope: effectivePathScope,
            execGit: customExecGit,
          })
          if (gitRes && gitRes.ok) {
            if (gitRes.binary || /^Binary files .* differ/m.test(gitRes.unifiedDiff || '')) {
              return buildBinaryFallback({ displayPath, relPath, rootPath })
            }
            if (typeof gitRes.unifiedDiff === 'string' && gitRes.unifiedDiff.trim()) {
              return {
                ok: true,
                available: true,
                source: 'git-diff',
                unifiedDiff: gitRes.unifiedDiff,
                isPureAddOrDelete: Boolean(gitRes.isPureAddOrDelete),
                truncated: Boolean(gitRes.truncated),
                gitRoot: gitRes.gitRoot || resolvedGitRoot,
                pathScope: effectivePathScope,
                path: displayPath,
                relPath,
                rootPath,
              }
            }
            if ((gitRes.oldText !== null || gitRes.newText !== null) && gitRes.oldText !== gitRes.newText) {
              return {
                ok: true,
                available: true,
                source: 'git-diff',
                unifiedDiff: '',
                diffs: [
                  {
                    path: gitRes.path || relPath,
                    oldText: gitRes.oldText,
                    newText: gitRes.newText,
                  },
                ],
                isPureAddOrDelete: Boolean(gitRes.isPureAddOrDelete),
                truncated: Boolean(gitRes.truncated),
                gitRoot: gitRes.gitRoot || resolvedGitRoot,
                pathScope: effectivePathScope,
                path: displayPath,
                relPath,
                rootPath,
              }
            }
          }

          // Working tree is clean (likely already committed): fall back to turn's commit or latest commit touching this file.
          const fallbackSha =
            cleanCommit ||
            (await runGitLastCommit({
              cwd: rootPath,
              relPath,
              pathScope: effectivePathScope,
            }))
          if (fallbackSha && COMMIT_SHA_RE.test(fallbackSha)) {
            const commitRes = await runExtractGitDiff({
              rootPath,
              relPath,
              commit: fallbackSha,
              mode: 'patch',
              pathScope: effectivePathScope,
              execGit: customExecGit,
            })
            if (
              commitRes &&
              commitRes.ok &&
              typeof commitRes.unifiedDiff === 'string' &&
              commitRes.unifiedDiff.trim()
            ) {
              if (commitRes.binary || /^Binary files .* differ/m.test(commitRes.unifiedDiff)) {
                return buildBinaryFallback({ displayPath, relPath, rootPath })
              }
              return {
                ok: true,
                available: true,
                source: 'git-commit',
                commit: fallbackSha,
                unifiedDiff: commitRes.unifiedDiff,
                isPureAddOrDelete: Boolean(commitRes.isPureAddOrDelete),
                truncated: Boolean(commitRes.truncated),
                gitRoot: commitRes.gitRoot || resolvedGitRoot,
                pathScope: effectivePathScope,
                path: displayPath,
                relPath,
                rootPath,
              }
            }
          }
        } catch {
          /* fall through to honest fallback */
        }
      }
    }

    return {
      ok: true,
      available: false,
      source: 'none',
      fallbackToFile: true,
      path: displayPath,
      relPath,
      rootPath,
      reason: '无法提取该轮文本差异，已切换为完整文件预览',
    }
  }

  async function getTurnDiff(input = {}) {
    const sessionId = String(input.sessionId || '').trim()
    const seq = Number(input.seq) || 0
    const turn = Number(input.turn) || 0
    const startSeq = Number(input.startSeq) || 0
    const endSeq = Number(input.endSeq) || 0
    const turns = Array.isArray(input.turns) ? input.turns : null
    const isRangeMode = (startSeq > 0 && endSeq >= startSeq) || Boolean(turns && turns.length > 1)
    const rawFilePath = String(input.filePath || '').trim()
    const rootPath = String(input.cwd || '').trim()
    const rawCommit = String(input.commit || '').trim()
    const cleanCommit = COMMIT_SHA_RE.test(rawCommit) ? rawCommit : ''
    const rawFromCommit = String(input.fromCommit || '').trim()
    const rawToCommit = String(input.toCommit || '').trim()
    const cleanFromCommit = COMMIT_SHA_RE.test(rawFromCommit) ? rawFromCommit : ''
    const cleanToCommit = COMMIT_SHA_RE.test(rawToCommit) ? rawToCommit : ''
    const hasCommitRange = Boolean(
      cleanFromCommit && cleanToCommit && cleanFromCommit.toLowerCase() !== cleanToCommit.toLowerCase(),
    )
    const mode = String(input.mode || '')
      .trim()
      .toLowerCase()
    const explicitPathScope = String(input.pathScope || '')
      .trim()
      .toLowerCase()

    if (mode === 'manifest' && (cleanCommit || hasCommitRange) && !rawFilePath) {
      return resolveCommitRangeManifest({
        rootPath,
        cleanCommit,
        cleanFromCommit,
        cleanToCommit,
        hasCommitRange,
      })
    }

    if (!rawFilePath) {
      return {
        ok: true,
        available: false,
        source: 'none',
        fallbackToFile: true,
        path: '',
        relPath: '',
        rootPath,
        reason: '缺少目标文件路径',
      }
    }

    const relPath = normalizeFilePathKey(rawFilePath, rootPath) || toSlash(rawFilePath)
    const displayPath = path.basename(rawFilePath) || relPath

    if (!isSafeRelTarget(rawFilePath, relPath)) {
      return {
        ok: true,
        available: false,
        source: 'none',
        fallbackToFile: true,
        path: displayPath,
        relPath: '',
        rootPath,
        reason: '目标文件路径非法或超出工作目录',
      }
    }

    if (BINARY_EXT_RE.test(relPath)) {
      return buildBinaryFallback({ displayPath, relPath, rootPath })
    }

    if (mode === 'patch' && (cleanCommit || hasCommitRange) && rootPath) {
      return resolveSingleCommitDiff({
        rootPath,
        relPath,
        displayPath,
        explicitPathScope,
        cleanCommit,
        cleanFromCommit,
        cleanToCommit,
        hasCommitRange,
      })
    }

    if (isRangeMode) {
      return resolveChapterRangeDiff({
        sessionId,
        startSeq,
        endSeq,
        turns,
        rawFilePath,
        relPath,
        displayPath,
        rootPath,
        explicitPathScope,
      })
    }

    return resolveSingleTurnDiff({
      sessionId,
      seq,
      turn,
      rawFilePath,
      relPath,
      displayPath,
      rootPath,
      cleanCommit,
      explicitPathScope,
    })
  }

  return { getTurnDiff }
}

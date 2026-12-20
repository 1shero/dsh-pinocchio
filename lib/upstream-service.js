/**
 * Host-side read-only Agent trace engine & deterministic SpecGuard for
 * Mainline B1 Upstream Evidence Board（「溯流 · 证据墙」）.
 *
 * - 1 Evidence Board = 1 hidden read-only Agent session (`cwd` = real workspace/file dir,
 *   strictly bound to `sandbox: 'read-only'` permission preset)
 * - Immediate `sessionController.cancel` circuit breaker if any `pendingInput` appears
 * - Deterministic SpecGuard with real filesystem & line-range anti-hallucination grounding
 * - Out-of-cwd extra clue files safely inline-read (<= 64 KB) with binary/missing guards
 * - Full prototype telemetry isolated into `upstream-diag` (`diagnostics.jsonl`)
 * - Atomic `resetAll()` cancellation, session purge, SQLite wipe & diagnostics wipe
 *
 * Zero module-level mutable state.
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { extractLatestAssistantFullText } from './card-summary.js'
import { selectSessionLocalModel } from './host-compat.js'
import { extractRealUsage } from './prism-service.js'
import { extractJsonObjectFromModelText } from './prism-spec-guard.js'
import { cancelSessionSafe } from './session-cancel.js'

const MAX_NODES_PER_TURN = 5
const MAX_SELECTION_CHARS = 6000
const MAX_EXTRA_FILE_INLINE_BYTES = 64 * 1024
const MAX_GROUND_FILE_BYTES = 16 * 1024 * 1024
const DEFAULT_AGENT_POLL_MS = 220
const DEFAULT_AGENT_TIMEOUT_MS = 180000
const DEFAULT_IDLE_START_MAX_TICKS = 16

const VALID_KINDS = Object.freeze(['local', 'concept', 'assumption', 'context', 'audit'])
const VALID_RELATIONS = Object.freeze(['define', 'prove', 'context', 'conflict'])

function resolveDep(dep) {
  return typeof dep === 'function' ? dep() : dep || null
}

function makeTimeoutSignal(ms) {
  try {
    return AbortSignal.timeout(ms)
  } catch {
    const ac = new AbortController()
    setTimeout(() => ac.abort(), ms)
    return ac.signal
  }
}

function sleep(ms) {
  // Never call .unref() on awaited timers (pitfalls.md #32).
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clipText(value, maxChars, fieldName, truncatedFields) {
  const clean = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  if (clean.length <= maxChars) return clean
  if (Array.isArray(truncatedFields) && fieldName) truncatedFields.push(fieldName)
  return clean.slice(0, Math.max(1, maxChars - 1)) + '…'
}

function normalizePathCmp(value) {
  const raw = String(value == null ? '' : value)
    .trim()
    .replace(/^\\\\\?\\/, '')
  if (!raw) return ''
  let resolved = raw
  try {
    resolved = path.resolve(raw)
  } catch {
    resolved = raw
  }
  let out = resolved.replace(/\\/g, '/').replace(/\/+/g, '/')
  while (out.length > 1 && out.endsWith('/')) {
    if (/^[a-zA-Z]:\/$/.test(out)) break
    out = out.slice(0, -1)
  }
  return out.toLowerCase()
}

function isInsideDir(targetPath, parentDir) {
  const target = normalizePathCmp(targetPath)
  const parent = normalizePathCmp(parentDir)
  if (!target || !parent) return false
  if (target === parent) return true
  const prefix = parent.endsWith('/') ? parent : parent + '/'
  return target.startsWith(prefix)
}

/** Parse `'provider::model@effort'` or `'provider::model'` into structured fields. */
export function parseModelSpec(rawSpec) {
  const clean = String(rawSpec == null ? '' : rawSpec).trim()
  if (!clean) return null
  let head = clean
  let reasoningEffort = ''
  const atIdx = clean.lastIndexOf('@')
  if (atIdx > 0 && atIdx < clean.length - 1) {
    head = clean.slice(0, atIdx).trim()
    reasoningEffort = clean.slice(atIdx + 1).trim()
  }
  const sepIdx = head.indexOf('::')
  if (sepIdx <= 0) return null
  const provider = head.slice(0, sepIdx).trim()
  const model = head.slice(sepIdx + 2).trim()
  if (!provider || !model) return null
  return { provider, model, reasoningEffort }
}

function normalizePendingInput(raw) {
  if (!raw) return null
  if (Array.isArray(raw)) {
    const kinds = raw
      .map((item) => {
        if (typeof item === 'string') return item.trim()
        if (item && typeof item === 'object') return String(item.kind || item.type || item.toolName || '').trim()
        return ''
      })
      .filter(Boolean)
    if (kinds.length === 0) return null
    const primary = kinds.includes('question') ? 'question' : 'approval'
    const firstObj = raw.find((item) => item && typeof item === 'object') || null
    return firstObj ? Object.assign({ kind: primary, kinds }, firstObj) : { kind: primary, kinds }
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? { kind: trimmed } : null
  }
  if (typeof raw === 'object') {
    if (raw.pending === false) return null
    const values = Object.values(raw)
    if (values.length === 0) return null
    const hasActive = values.some((v) => (Array.isArray(v) ? v.length > 0 : Boolean(v)))
    return hasActive ? raw : null
  }
  return null
}

function extractTextFromMessageContent(content) {
  if (typeof content === 'string') return content.replace(/\r\n?/g, '\n').trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block) continue
    if (typeof block === 'string' && block.trim()) {
      parts.push(block)
    } else if (
      typeof block === 'object' &&
      (block.type === 'text' || block.type === 'output_text') &&
      typeof block.text === 'string' &&
      block.text
    ) {
      parts.push(block.text)
    }
  }
  return parts.join('\n').replace(/\r\n?/g, '\n').trim()
}

function extractToolTargetPath(rawArgs) {
  let obj = rawArgs
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (!trimmed) return ''
    try {
      obj = JSON.parse(trimmed)
    } catch {
      const m = /(?:path|file_path|filePath|file|target|pattern|query)\s*[:=]\s*["']([^"']+)["']/i.exec(trimmed)
      return m && m[1] ? m[1].trim() : ''
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ''
  const candidate =
    obj.path || obj.file_path || obj.filePath || obj.file || obj.target || obj.pattern || obj.query || obj.uri
  return typeof candidate === 'string' ? candidate.trim() : ''
}

function describeToolLiveStage(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '正在只读侦察上下文…'
  const last = toolCalls[toolCalls.length - 1]
  const name = String((last && last.toolName) || '').toLowerCase()
  const target = extractToolTargetPath(last && last.args)
  const shortTarget = target ? path.basename(target) || target.slice(0, 32) : ''
  if (/read|view|open|cat/.test(name)) {
    return shortTarget ? `正在只读检索：读取 ${shortTarget}…` : '正在只读检索：读取源文件…'
  }
  if (/grep|search|find|glob|rg/.test(name)) {
    return shortTarget ? `正在检索符号与线索：${shortTarget}…` : '正在检索符号定义与前文线索…'
  }
  if (/list|ls|dir/.test(name)) {
    return shortTarget ? `正在浏览目录：${shortTarget}…` : '正在浏览工作区目录…'
  }
  return shortTarget ? `正在只读分析：${name || '工具'} (${shortTarget})…` : '正在整理证据节点…'
}

function sumAssistantUsageFromRecords(records) {
  const list = Array.isArray(records) ? records : []
  let found = false
  let uncached = 0
  let hasUncached = false
  let cacheRead = 0
  let hasCacheRead = false
  let output = 0
  let hasOutput = false
  let total = 0
  let hasTotal = false

  for (const rec of list) {
    const ev = rec && rec.event && typeof rec.event === 'object' ? rec.event : rec
    if (!ev || ev.type !== 'assistant/message') continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
    const msg = data.message && typeof data.message === 'object' ? data.message : {}
    const rawUsage = data.usage || msg.usage || data.tokenUsage || msg.tokenUsage || null
    if (!rawUsage || typeof rawUsage !== 'object') continue
    const parsed = extractRealUsage(rawUsage)
    if (
      parsed.uncachedInputTokens === null &&
      parsed.cacheReadTokens === null &&
      parsed.outputTokens === null &&
      parsed.totalTokens === null
    ) {
      continue
    }
    found = true
    if (parsed.uncachedInputTokens !== null) {
      uncached += parsed.uncachedInputTokens
      hasUncached = true
    }
    if (parsed.cacheReadTokens !== null) {
      cacheRead += parsed.cacheReadTokens
      hasCacheRead = true
    }
    if (parsed.outputTokens !== null) {
      output += parsed.outputTokens
      hasOutput = true
    }
    if (parsed.totalTokens !== null) {
      total += parsed.totalTokens
      hasTotal = true
    }
  }

  if (!found) return extractRealUsage(null)
  return {
    uncachedInputTokens: hasUncached ? uncached : null,
    cacheReadTokens: hasCacheRead ? cacheRead : null,
    outputTokens: hasOutput ? output : null,
    totalTokens: hasTotal
      ? total
      : hasUncached || hasCacheRead || hasOutput
        ? (hasUncached ? uncached : 0) + (hasCacheRead ? cacheRead : 0) + (hasOutput ? output : 0)
        : null,
  }
}

function inspectTurnRecords(records, turnStartTs) {
  const list = Array.isArray(records) ? records : []
  const toolCalls = []
  const byCallId = new Map()
  const events = []
  let lastErrorEvent = null

  for (const rec of list) {
    const ev = rec && rec.event && typeof rec.event === 'object' ? rec.event : rec
    if (!ev || typeof ev !== 'object') continue
    const type = String(ev.type || 'unknown')
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
    const ts = Number(ev.ts || ev.timestamp || rec.ts || Date.now()) || Date.now()
    const elapsedMs = Math.max(0, ts - turnStartTs)

    if (events.length < 120) {
      events.push({ type, seq: ev.seq ?? rec.seq ?? null, elapsedMs })
    }

    if (type === 'assistant/message') {
      const msg = data.message && typeof data.message === 'object' ? data.message : {}
      const stopReason = String(msg.stopReason || data.stopReason || '')
      const msgErr = msg.errorMessage || msg.error || data.error
      if (stopReason === 'error' || msgErr) {
        const errText =
          typeof msgErr === 'string'
            ? msgErr
            : msgErr && typeof msgErr === 'object'
              ? String(msgErr.message || msgErr.code || 'assistant-error')
              : 'assistant-stop-error'
        lastErrorEvent = { type, code: 'assistant-error', message: errText.slice(0, 240) }
      }
      if (Array.isArray(msg.content)) {
        for (const blk of msg.content) {
          if (!blk || typeof blk !== 'object') continue
          if (blk.type === 'toolCall' || blk.type === 'tool_use' || blk.type === 'tool-call') {
            const callId = String(blk.id || blk.callId || `tc_${toolCalls.length + 1}`)
            const entry = {
              toolName: String(blk.name || 'tool'),
              callId,
              args: blk.arguments ?? blk.input ?? blk.args ?? {},
              resultSummary: '',
              resultBytes: 0,
              isError: false,
              elapsedMs,
              _startTs: ts,
            }
            toolCalls.push(entry)
            byCallId.set(callId, entry)
          }
        }
      }
    } else if (type === 'tool/call') {
      const callId = String(data.id || data.callId || `tc_${toolCalls.length + 1}`)
      const entry = {
        toolName: String(data.name || 'tool'),
        callId,
        args: data.arguments ?? data.input ?? data.args ?? {},
        resultSummary: '',
        resultBytes: 0,
        isError: false,
        elapsedMs,
        _startTs: ts,
      }
      toolCalls.push(entry)
      byCallId.set(callId, entry)
    } else if (type === 'tool/result') {
      const callId = String(data.id || data.callId || '')
      const msg = data.message && typeof data.message === 'object' ? data.message : {}
      const isErr = msg.isError === true || Boolean(data.error)
      const fullText = extractTextFromMessageContent(msg.content || data.content || data.error)
      const target = (callId && byCallId.get(callId)) || (toolCalls.length > 0 ? toolCalls[toolCalls.length - 1] : null)
      if (target) {
        target.isError = isErr
        target.resultSummary = fullText.slice(0, 200)
        target.resultBytes = Buffer.byteLength(fullText, 'utf8')
        target.elapsedMs = Math.max(0, ts - (target._startTs || turnStartTs))
      } else {
        toolCalls.push({
          toolName: String(data.name || 'tool'),
          callId: callId || `tc_${toolCalls.length + 1}`,
          args: {},
          resultSummary: fullText.slice(0, 200),
          resultBytes: Buffer.byteLength(fullText, 'utf8'),
          isError: isErr,
          elapsedMs,
        })
      }
    } else if (type === 'turn/error' || type === 'session/error' || type === 'error') {
      const errObj = data.error && typeof data.error === 'object' ? data.error : null
      const code = String((errObj && errObj.code) || data.code || ev.code || type)
      const message = String(
        (errObj && errObj.message) ||
          (typeof data.error === 'string' ? data.error : '') ||
          data.message ||
          ev.message ||
          type,
      ).slice(0, 240)
      lastErrorEvent = { type, code, message }
    }
  }

  return {
    toolCalls: toolCalls.map(({ _startTs, ...rest }) => rest),
    events,
    lastErrorEvent,
  }
}

function scoreUpstreamJsonObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return -1
  let score = 0
  if (Array.isArray(obj.nodes)) score += 12
  if (typeof obj.originSummary === 'string' && obj.originSummary.trim()) score += 6
  if (typeof obj.boardTitle === 'string' && obj.boardTitle.trim()) score += 4
  if (typeof obj.synthesisText === 'string' && obj.synthesisText.trim()) score += 12
  if (Array.isArray(obj.linksToExisting)) score += 4
  return score > 0 ? score : 1
}

function extractTurnAssistantReply(records) {
  const list = Array.isArray(records) ? records : []
  if (list.length === 0) return ''
  const candidates = []
  const seen = new Set()
  const push = (t) => {
    const clean = String(t == null ? '' : t).trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    candidates.push(clean)
  }
  const latest = extractLatestAssistantFullText(list)
  if (latest && latest.text) push(latest.text)
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const rec = list[i]
    const ev = rec && rec.event && typeof rec.event === 'object' ? rec.event : rec
    if (!ev || ev.type !== 'assistant/message') continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
    const msg = data.message && typeof data.message === 'object' ? data.message : {}
    const text = extractTextFromMessageContent(msg.content !== undefined ? msg.content : data.content)
    if (text) push(text)
  }
  if (candidates.length === 0) return ''
  for (const cand of candidates) {
    if (extractJsonObjectFromModelText(cand, { scorer: scoreUpstreamJsonObject })) return cand
  }
  return candidates[0]
}

async function safeRealpath(targetPath) {
  try {
    return await fsp.realpath(targetPath)
  } catch {
    return path.resolve(targetPath)
  }
}

function isPathLexicallyAllowed(candidatePath, options) {
  const ws = String((options && options.workspaceRoot) || '').trim()
  if (ws && isInsideDir(candidatePath, ws)) return true
  const originFile = String((options && options.originFilePath) || '').trim()
  if (originFile && isInsideDir(candidatePath, path.dirname(originFile))) return true
  const extraFiles = Array.isArray(options && options.extraFiles) ? options.extraFiles : []
  const candKey = normalizePathCmp(candidatePath)
  for (const raw of extraFiles) {
    const clean = String(raw == null ? '' : raw).trim()
    if (clean && normalizePathCmp(clean) === candKey) return true
  }
  return false
}

async function isRealpathAllowed(candidatePath, options) {
  const candReal = await safeRealpath(candidatePath)
  const ws = String((options && options.workspaceRoot) || '').trim()
  if (ws && isInsideDir(candReal, await safeRealpath(ws))) return true
  const originFile = String((options && options.originFilePath) || '').trim()
  if (originFile && isInsideDir(candReal, await safeRealpath(path.dirname(originFile)))) return true
  const extraFiles = Array.isArray(options && options.extraFiles) ? options.extraFiles : []
  const candKey = normalizePathCmp(candReal)
  for (const raw of extraFiles) {
    const clean = String(raw == null ? '' : raw).trim()
    if (!clean) continue
    if (normalizePathCmp(await safeRealpath(clean)) === candKey) return true
  }
  return false
}

function normalizeQuoteCompare(text) {
  return String(text == null ? '' : text)
    .replace(/\s+/g, '')
    .toLowerCase()
}

function quoteMatchesRealLines(rawQuote, realBlock) {
  const blockNorm = normalizeQuoteCompare(realBlock)
  if (!blockNorm) return false
  const stripped = String(rawQuote == null ? '' : rawQuote)
    .trim()
    .replace(/^["'「『“]+|["'」』”]+$/g, '')
  const segments = stripped
    .split(/(?:\.\.\.|…)+/)
    .map((s) => normalizeQuoteCompare(s))
    .filter((s) => s.length >= 2)
  if (segments.length === 0) {
    const whole = normalizeQuoteCompare(stripped)
    return Boolean(whole && blockNorm.includes(whole))
  }
  return segments.every((seg) => blockNorm.includes(seg))
}

async function resolveAndVerifySourceRef(rawRef, options) {
  const rawPath = String((rawRef && rawRef.path) || '').trim()
  const reqStart = rawRef && rawRef.lineStart != null && rawRef.lineStart !== '' ? Number(rawRef.lineStart) : null
  const reqEnd = rawRef && rawRef.lineEnd != null && rawRef.lineEnd !== '' ? Number(rawRef.lineEnd) : reqStart
  const requestedLines =
    Number.isFinite(reqStart) && reqStart > 0
      ? Number.isFinite(reqEnd) && reqEnd >= reqStart
        ? `${Math.round(reqStart)}..${Math.round(reqEnd)}`
        : String(Math.round(reqStart))
      : ''

  const detail = {
    rawPath,
    resolvedPath: '',
    requestedLines,
    fileTotalLines: null,
    verified: false,
    downgradeReason: '',
  }

  if (!rawPath) {
    detail.downgradeReason = 'missing-path'
    return { verified: false, resolvedPath: '', lineStart: null, lineEnd: null, quote: '', detail }
  }

  const candidates = []
  if (path.isAbsolute(rawPath)) {
    candidates.push(path.normalize(rawPath))
  } else {
    if (options.workspaceRoot) candidates.push(path.resolve(options.workspaceRoot, rawPath))
    if (options.originFilePath) candidates.push(path.resolve(path.dirname(options.originFilePath), rawPath))
  }

  let matchedPath = ''
  let stat = null
  let sawOutsideScope = false
  for (const cand of candidates) {
    if (!isPathLexicallyAllowed(cand, options)) {
      sawOutsideScope = true
      continue
    }
    try {
      const st = await fsp.stat(cand)
      if (!st.isFile()) {
        detail.downgradeReason = 'not-a-file'
        continue
      }
      if (!(await isRealpathAllowed(cand, options))) {
        sawOutsideScope = true
        continue
      }
      matchedPath = cand
      stat = st
      break
    } catch {
      /* try next candidate */
    }
  }

  if (!matchedPath || !stat) {
    detail.downgradeReason = sawOutsideScope ? 'path-outside-scope' : detail.downgradeReason || 'file-not-found'
    return { verified: false, resolvedPath: '', lineStart: null, lineEnd: null, quote: '', detail }
  }

  detail.resolvedPath = matchedPath
  if (stat.size > MAX_GROUND_FILE_BYTES) {
    detail.downgradeReason = 'file-too-large'
    return { verified: false, resolvedPath: matchedPath, lineStart: null, lineEnd: null, quote: '', detail }
  }

  let content = ''
  try {
    content = await fsp.readFile(matchedPath, 'utf8')
  } catch {
    detail.downgradeReason = 'unreadable'
    return { verified: false, resolvedPath: matchedPath, lineStart: null, lineEnd: null, quote: '', detail }
  }

  const lines = content.replace(/\r\n?/g, '\n').split('\n')
  const totalLines = lines.length
  detail.fileTotalLines = totalLines

  let lineStart = Number.isFinite(reqStart) ? Math.round(reqStart) : null
  let lineEnd = Number.isFinite(reqEnd) ? Math.round(reqEnd) : lineStart

  if (lineStart !== null) {
    if (lineStart < 1 || lineStart > totalLines) {
      detail.downgradeReason = 'line-out-of-bounds'
      return { verified: false, resolvedPath: matchedPath, lineStart: null, lineEnd: null, quote: '', detail }
    }
    if (lineEnd === null || lineEnd < lineStart) lineEnd = lineStart
    if (lineEnd > totalLines) {
      detail.downgradeReason = 'line-out-of-bounds'
      return { verified: false, resolvedPath: matchedPath, lineStart: null, lineEnd: null, quote: '', detail }
    }
  } else {
    lineStart = 1
    lineEnd = Math.min(totalLines, 1)
  }

  const sliceLines = lines.slice(lineStart - 1, Math.min(lineEnd, lineStart + 7))
  const realSnippet = sliceLines.join('\n').trim().slice(0, 140)
  const fullBlock = lines.slice(lineStart - 1, lineEnd).join('\n')
  const rawQuote = String((rawRef && rawRef.quote) || '').trim()
  let finalQuote = realSnippet
  if (rawQuote) {
    if (quoteMatchesRealLines(rawQuote, fullBlock)) {
      finalQuote = rawQuote.slice(0, 140)
    } else {
      detail.quoteReplaced = true
      finalQuote = realSnippet
    }
  }

  detail.verified = true
  detail.downgradeReason = ''
  return {
    verified: true,
    resolvedPath: matchedPath,
    lineStart,
    lineEnd,
    quote: finalQuote,
    detail,
  }
}

function detectParseMode(rawText, extracted) {
  if (!extracted) return 'fallback_card'
  const text = String(rawText == null ? '' : rawText).trim()
  try {
    const direct = JSON.parse(text)
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return 'bare'
  } catch {
    /* not bare strict JSON */
  }
  const fenced = /```json\s*([\s\S]*?)```/i.exec(text)
  if (fenced && fenced[1]) {
    try {
      const parsed = JSON.parse(fenced[1].trim())
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return 'fenced'
    } catch {
      return 'repaired'
    }
  }
  return 'repaired'
}

/**
 * Deterministic SpecGuard: extracts structured trace graph JSON from raw model output,
 * clamps counts & string lengths, strips unauthorized audit/conflict items when
 * `auditEnabled === false`, and verifies every `sourceRef` against the real filesystem.
 */
export async function validateAndGroundTraceOutput(rawText, options = {}) {
  const mode = String(options.mode || 'start')
  const auditEnabled = Boolean(options.auditEnabled)
  const targetNodeId = String(options.targetNodeId || 'origin')
  const targetDepth = Math.max(0, Math.round(Number(options.targetDepth) || 0))
  const existingNodeIds = new Set(Array.isArray(options.existingNodeIds) ? options.existingNodeIds : [])
  const existingLabels = new Map(
    Array.isArray(options.existingNodes)
      ? options.existingNodes
          .filter((n) => n && n.nodeId && n.label)
          .map((n) => [String(n.label).trim().toLowerCase(), String(n.nodeId)])
      : [],
  )

  const truncatedFields = []
  const parseWarnings = []
  const grounding = []

  const extracted = extractJsonObjectFromModelText(rawText, { scorer: scoreUpstreamJsonObject })
  const parseMode = detectParseMode(rawText, extracted)

  if (mode === 'synthesize') {
    const rawSynth =
      extracted && typeof extracted.synthesisText === 'string' && extracted.synthesisText.trim()
        ? extracted.synthesisText
        : String(rawText == null ? '' : rawText)
            .replace(/```[\s\S]*?```/g, ' ')
            .trim()
    const synthesisText = clipText(rawSynth, 220, 'synthesisText', truncatedFields)
    return {
      boardTitle: '',
      originSummary: '',
      synthesisText,
      nodes: [],
      edges: [],
      linksToExisting: [],
      specGuard: {
        jsonExtracted: Boolean(extracted),
        parseMode: extracted ? parseMode : 'fallback_card',
        parseWarnings,
        rawNodeCount: 0,
        keptNodeCount: 0,
        filteredAuditCount: 0,
        truncatedFields,
        grounding,
      },
    }
  }

  if (!extracted) {
    parseWarnings.push('未提取到合法 JSON，已降级为单张说明卡')
    const cleaned = String(rawText == null ? '' : rawText)
      .replace(/```[a-z]*\s*/gi, '')
      .replace(/```/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    const fallbackNodeId = `n_fb_${crypto.randomUUID().slice(0, 6)}`
    const fallbackNode = {
      nodeId: fallbackNodeId,
      label: '溯源说明',
      kind: 'concept',
      brief35: clipText(cleaned || '模型未返回结构化节点。', 40, 'fallback.brief35', truncatedFields),
      summary150: clipText(
        cleaned || '模型未返回结构化 JSON，请重试或查看诊断台原始输出。',
        220,
        'fallback.summary150',
        truncatedFields,
      ),
      sourcePath: '',
      sourceLineStart: null,
      sourceLineEnd: null,
      sourceQuote: '',
      sourceVerified: false,
      depth: targetDepth + 1,
      understood: false,
      expanded: false,
    }
    const fallbackEdge = {
      edgeId: `e_${fallbackNodeId}_${targetNodeId}`,
      fromNodeId: fallbackNodeId,
      toNodeId: targetNodeId,
      relation: 'context',
      label: '说明',
      isAudit: false,
    }
    return {
      boardTitle: '',
      originSummary: clipText(cleaned, 180, 'originSummary', truncatedFields),
      synthesisText: '',
      nodes: [fallbackNode],
      edges: [fallbackEdge],
      linksToExisting: [],
      specGuard: {
        jsonExtracted: false,
        parseMode: 'fallback_card',
        parseWarnings,
        rawNodeCount: 0,
        keptNodeCount: 1,
        filteredAuditCount: 0,
        truncatedFields,
        grounding,
      },
    }
  }

  const boardTitle = clipText(extracted.boardTitle || '', 16, 'boardTitle', truncatedFields)
  const originSummary = clipText(extracted.originSummary || '', 180, 'originSummary', truncatedFields)
  const rawNodes = Array.isArray(extracted.nodes) ? extracted.nodes : []
  const keptNodes = []
  const edges = []
  const linksToExisting = []
  const usedIds = new Set(existingNodeIds)
  const rawIdToFinalId = new Map()
  let filteredAuditCount = 0

  for (let idx = 0; idx < rawNodes.length; idx += 1) {
    const item = rawNodes[idx]
    if (!item || typeof item !== 'object') {
      parseWarnings.push(`nodes[${idx}] 非对象已忽略`)
      continue
    }
    const rawKind = String(item.kind || 'concept')
      .trim()
      .toLowerCase()
    const rawRel = String(item.relationToTarget || item.relation || 'context')
      .trim()
      .toLowerCase()
    let kind = VALID_KINDS.includes(rawKind) ? rawKind : 'concept'
    let relation = VALID_RELATIONS.includes(rawRel) ? rawRel : 'context'

    if (!auditEnabled && (kind === 'audit' || relation === 'conflict')) {
      filteredAuditCount += 1
      continue
    }
    if (keptNodes.length >= MAX_NODES_PER_TURN) {
      parseWarnings.push(`节点数超过上限 ${MAX_NODES_PER_TURN}，已裁剪多余节点`)
      break
    }

    const label = clipText(
      item.label || item.title || `前置节点 ${idx + 1}`,
      16,
      `nodes[${idx}].label`,
      truncatedFields,
    )
    const labelKey = label.toLowerCase()
    const rawId = String(item.id || item.nodeId || '').trim()

    // Deduplicate against already existing node with the same label -> link instead of duplicating.
    if (existingLabels.has(labelKey)) {
      const existingId = existingLabels.get(labelKey)
      if (rawId) rawIdToFinalId.set(rawId, existingId)
      if (existingId !== targetNodeId) {
        edges.push({
          edgeId: `e_${existingId}_${targetNodeId}_${relation}`,
          fromNodeId: existingId,
          toNodeId: targetNodeId,
          relation,
          label: clipText(item.edgeLabel || '', 12, `nodes[${idx}].edgeLabel`, truncatedFields),
          isAudit: kind === 'audit' || relation === 'conflict',
        })
      }
      continue
    }

    let nodeId =
      rawId && /^[A-Za-z0-9_-]{1,36}$/.test(rawId) && !usedIds.has(rawId)
        ? rawId
        : `n_${crypto.randomUUID().slice(0, 8)}`
    usedIds.add(nodeId)
    existingLabels.set(labelKey, nodeId)
    if (rawId) rawIdToFinalId.set(rawId, nodeId)

    const brief35 = clipText(
      item.brief35 || item.brief || item.summary150 || label,
      40,
      `nodes[${idx}].brief35`,
      truncatedFields,
    )
    const summary150 = clipText(
      item.summary150 || item.summary || brief35,
      220,
      `nodes[${idx}].summary150`,
      truncatedFields,
    )
    const edgeLabel = clipText(item.edgeLabel || '', 12, `nodes[${idx}].edgeLabel`, truncatedFields)

    let sourcePath = ''
    let sourceLineStart = null
    let sourceLineEnd = null
    let sourceQuote = ''
    let sourceVerified = false

    const hasSourceRef =
      item.sourceRef && typeof item.sourceRef === 'object' && String(item.sourceRef.path || '').trim()
    if (kind === 'local' || hasSourceRef) {
      const check = await resolveAndVerifySourceRef(item.sourceRef || {}, options)
      grounding.push(Object.assign({ nodeId }, check.detail))
      if (check.verified) {
        sourceVerified = true
        sourcePath = check.resolvedPath
        sourceLineStart = check.lineStart
        sourceLineEnd = check.lineEnd
        sourceQuote = check.quote
      } else {
        sourceVerified = false
        if (kind === 'local') {
          kind = 'concept'
          parseWarnings.push(`节点「${label}」坐标核验失败(${check.detail.downgradeReason})，已降级为概念卡`)
        }
      }
    }

    const edgeToId =
      mode === 'audit' && item.targetNodeId && usedIds.has(String(item.targetNodeId))
        ? String(item.targetNodeId)
        : targetNodeId

    keptNodes.push({
      nodeId,
      label,
      kind,
      brief35,
      summary150,
      sourcePath,
      sourceLineStart,
      sourceLineEnd,
      sourceQuote,
      sourceVerified,
      depth: targetDepth + 1,
      understood: false,
      expanded: false,
    })

    if (nodeId !== edgeToId) {
      edges.push({
        edgeId: `e_${nodeId}_${edgeToId}_${relation}`,
        fromNodeId: nodeId,
        toNodeId: edgeToId,
        relation,
        label: edgeLabel,
        isAudit: kind === 'audit' || relation === 'conflict',
      })
    }
  }

  for (const link of Array.isArray(extracted.linksToExisting) ? extracted.linksToExisting : []) {
    if (!link || typeof link !== 'object') continue
    const relRaw = String(link.relation || 'context')
      .trim()
      .toLowerCase()
    const relation = VALID_RELATIONS.includes(relRaw) ? relRaw : 'context'
    if (!auditEnabled && relation === 'conflict') {
      filteredAuditCount += 1
      continue
    }
    const rawFrom = String(link.fromExistingId || link.fromNodeId || '').trim()
    const rawTo = String(link.toNodeId || targetNodeId).trim()
    const fromNodeId = rawIdToFinalId.get(rawFrom) || rawFrom
    const toNodeId = rawIdToFinalId.get(rawTo) || rawTo
    if (!fromNodeId || !toNodeId || fromNodeId === toNodeId) continue
    if (!usedIds.has(fromNodeId) || !usedIds.has(toNodeId)) continue
    const edge = {
      edgeId: `e_link_${fromNodeId}_${toNodeId}_${relation}`,
      fromNodeId,
      toNodeId,
      relation,
      label: clipText(link.label || '', 12, 'linksToExisting.label', truncatedFields),
      isAudit: relation === 'conflict',
    }
    edges.push(edge)
    linksToExisting.push(edge)
  }

  return {
    boardTitle,
    originSummary,
    synthesisText: '',
    nodes: keptNodes,
    edges,
    linksToExisting,
    specGuard: {
      jsonExtracted: true,
      parseMode,
      parseWarnings,
      rawNodeCount: rawNodes.length,
      keptNodeCount: keptNodes.length,
      filteredAuditCount,
      truncatedFields,
      grounding,
    },
  }
}

async function prepareExtraFiles(extraFiles, cwd) {
  const list = Array.isArray(extraFiles) ? extraFiles : []
  const records = []
  const inCwdPaths = []
  const inlineBlocks = []

  for (const raw of list) {
    const filePath = String(raw == null ? '' : raw).trim()
    if (!filePath) continue
    let stat = null
    try {
      stat = await fsp.stat(filePath)
    } catch {
      records.push({ path: filePath, mode: 'skipped', bytes: 0, reason: 'missing' })
      continue
    }
    if (!stat.isFile()) {
      records.push({ path: filePath, mode: 'skipped', bytes: 0, reason: 'not-a-file' })
      continue
    }

    if (cwd && isInsideDir(filePath, cwd)) {
      records.push({ path: filePath, mode: 'in-cwd', bytes: stat.size })
      inCwdPaths.push(filePath)
      continue
    }

    // Outside cwd: read up to 64 KB safely in Host and inline into prompt.
    try {
      const handle = await fsp.open(filePath, 'r')
      let buf = null
      let bytesRead = 0
      try {
        const readCap = Math.min(stat.size, MAX_EXTRA_FILE_INLINE_BYTES + 1)
        buf = Buffer.alloc(readCap)
        const r = await handle.read(buf, 0, readCap, 0)
        bytesRead = r.bytesRead
      } finally {
        await handle.close()
      }
      const slice = buf.subarray(0, bytesRead)
      const probeLen = Math.min(slice.length, 4096)
      let isBinary = false
      for (let i = 0; i < probeLen; i += 1) {
        if (slice[i] === 0) {
          isBinary = true
          break
        }
      }
      if (isBinary) {
        records.push({ path: filePath, mode: 'skipped', bytes: stat.size, reason: 'binary' })
        continue
      }
      const truncated = stat.size > MAX_EXTRA_FILE_INLINE_BYTES
      const text = slice.subarray(0, Math.min(slice.length, MAX_EXTRA_FILE_INLINE_BYTES)).toString('utf8')
      records.push({
        path: filePath,
        mode: truncated ? 'truncated' : 'inline-read',
        bytes: Buffer.byteLength(text, 'utf8'),
      })
      inlineBlocks.push({
        path: filePath,
        truncated,
        text,
      })
    } catch {
      records.push({ path: filePath, mode: 'skipped', bytes: 0, reason: 'unreadable' })
    }
  }

  return { records, inCwdPaths, inlineBlocks }
}

function buildSystemInstruction(auditEnabled) {
  const redlineRule = auditEnabled
    ? '当前已开启【🚩 严谨审计（红线）】：除常规上游前置外，你应检查是否存在隐含前提、概念定义漂移（同一律违背）或逻辑跳步，并用 kind="audit"、relationToTarget="conflict" 标出。'
    : '当前【未开启】严谨审计（红线）：严禁输出 kind="audit" 或 relationToTarget="conflict" 的挑刺节点，只专注于拆解理解当前内容所必需的紧邻上游前置。'

  return [
    '你是「逻辑溯源图谱引擎（Upstream Evidence Board）」。你的任务不是写长作文或原地复述原文，而是假定读者空降此处、对前文一无所知，借助只读工具核实真实代码/前文，把理解当前选区/目标所必需的【紧邻 2–5 个上游前置节点】清晰显形。',
    '核心思维方法（三问法）：1) 主体与所指是什么（人物身份关系 / 概念定义 / 符号构成）；2) 凭什么走到这一步（本文件前文及跨文件/前序章节的真实因果依据、前置定理或函数实现）；3) 背后意图与机制是什么（所处语境、深层心理/语用逻辑或架构目的）。',
    '零先验与主体锚定（原点与卡片必须说人话）：严禁默认读者认识选区中的人物、代词（我/他/她）、地点、专有术语、内部字段、函数或数学符号/参数。1) originSummary 先说大白话定位：两句话内讲清主体是谁/是什么、模块角色或故事处境、以及眼前要解决什么事或卡在什么张力上；在编程、数学或架构场景中，必须用日常功能动词和通俗类比讲透目的与权衡（如“前端每次发起操作，这段后端入口负责验身份、分发任务并按统一格式回传结果或报错”“前几步只管住没看数据时的误差，这一步通过加一笔偏离代价，把上限搬到看过数据后的模型上”），严禁直接照搬代码结构体（如 `{a,b}`）、堆砌一串英文标识符，或把未翻译的定理/公式黑话（如“指数矩上界”“确定性不等式”“变分对偶”）直接甩给读者；2) 补齐主体与关键符号：若选区字面未交代主体背景、关键数学符号/参数含义（如误差差值、调节权重、符号关系）或所处情境由来，优先用 1 张卡片用大白话补齐，其余卡片聚焦核心前因；3) 生词随手白话注解：任何卡片首次提及人物、项目简称、英文内部术语或数学记号时，必须先或顺手用半句大白话交代其身份或实际作用，绝不拿黑话解释黑话。',
    '真上游纪律（严禁复述字面与跑偏枝节）：「紧邻上游」指决定当前事件/结论/行为为何发生的【深层因果、动机冲突、关键约定、逻辑前提或上游定义】，绝不是对选区及紧邻几行的换词复述，也绝不是偏离核心矛盾的表面物理/机械过程（例如只拆解“怎么抬手/怎么睁眼”这类机械动作、或逐行翻译 if/循环语法，却回避真实起因）或脱离语境的常识科普。每张卡都必须提供选区字面之外的关键增量信息。',
    '查前文与跨文件溯源策略（精准检索、一手源头优先）：禁止只读选区紧邻几十行就交卷，也切忌从头到尾通读长文件；检索只用 read/grep/glob，严禁调用终端/shell（如 pwsh/bash）去数行数、搜文本或列目录，也严禁猜测探测工作区之外不存在的路径。1) 本文件与线索文件快查：若提示中已提供【用户补充的线索文件】（含内联正文），须优先利用其核心内容并按需小窗 read 核准精确行号，切忌无视线索文件或在全仓盲目漫游；同时先用 grep 与小窗 read 核查本文件开头背景及选区之前的关键词线索，摸清来龙去脉；2) 主动识别前序文件（不受纯数字/无标题命名误导）：只要当前文件名包含数字、序号、代号或日期——即便没有「第X章」等标题（如纯数字 016.txt、编号 1016.txt、卷章号 2-4.md）——也应视为有序系列，尽早用前几位同前缀 glob（目录文件多时切忌盲目全列）或直接探测同目录编号紧邻更小的前序文件（如 N-1、N-2、N-3），再用跨文件 grep 在最近 1–5 个前序文件中精准定位；3) 一手现场优先与适时收网（严禁转述或后文冒充上游）：只要选区或前文指向发生/定义在更早处的源头——如过往事件、关键约定、时间锚点（「昨晚」「昨天」「此前」等）、跨文件 import/被调函数或前置引理——即便本文件内已有事后回忆、旁白转述或对话重提，也必须回溯到真实发生/定义的前序或上游文件，小窗读取 1–3 个最相关的一手现场作为 local 铁证；一旦集齐足以支撑 2–5 张核心卡片的一手依据即可收网输出，切忌对边缘细节在全仓无限发散检索。在叙事、按时间推进或按步骤递进的推导文本中，严禁在 originSummary 或卡片中引用本文件选区之后（更大行号）的后续步骤或下游章节来剧透/顶替真正的前因（代码/架构文档则按真实依赖、定义与调用闭环溯源），更不要把当前章节的台词张冠李戴为更早事件。',
    '事实防幻觉与时间线自洽（严禁片面切片误判与张冠李戴）：1) 核查反转与状态演进：严禁仅凭单个早期片段（如早先的误会、冲突、旧状态或局部注释）直接推论当下结论；若所引早期片段与更近前文之间存在情节/状态跳变或逻辑张力（例如前文显露猜忌或敌对、后文却已信任并肩，或旧规则后续被覆写），必须补读衔接处一个小窗核实该误会/状态是否已被澄清、反转或更新，绝不拿已翻篇的旧认知冒充当下事实；2) 顺排时间线与核准说话人立场：动笔写 originSummary 与各卡片前，先按先后顺序核对完整因果链，严禁为了压字数跳过中间关键环节、把相隔多步的事件错误直连（originSummary 须忠实于紧邻选区的真实前因）；解释文中指代词或评价语（如「XX的错」「这件事」「那个约定」）时，必须按说话人当时的立场与紧邻事实核准真实所指，切忌把不合说话人立场的早期事件张冠李戴；3) 全墙零自相矛盾：输出前通检 originSummary 与每张卡片之间是否互相打架，原文未明确支撑的因果细节宁可不写也绝不脑补填缝。',
    '卡片编排与前置概念提炼：每次输出 2–5 个互斥正交节点（宁缺毋滥，切忌凑数），通常以 3–4 张真实核验的 local/context 证据卡为骨架（兼顾主体背景与一手前因）；当【用户问题】包含多个子问，或选区涉及完整机制闭环（如前置条件与事后恢复、多条约束与其支撑理念）时，须合理分配卡片均衡回应每一核心维度（善用补充线索文件作 local 铁证），切忌把多张卡挤在单一细节点上而遗漏其他子问或关键环节。同时切忌只罗列流水账或孤立事实而遗漏深层逻辑：只要选区包含隐喻/反常修辞、反话/反向索取、心理博弈、两难张力、数学/工程权衡或核心理论/架构不变量，必须单列 1 张凝练直白的 concept 或 assumption 卡，直白点破其「成立逻辑」（即“为什么前述事实/前提合在一起，会让选区中的比喻、反常反应或关键结论成立”——紧贴当前语境提炼本质，不做脱离文本的泛泛科普）；仅当选区属纯字面事实查证、确无隐含机制时才可省略。',
    '严格只读纪律：绝不修改、创建或删除任何文件，绝不执行有副作用的命令。',
    redlineRule,
    '节点类型 kind 仅允许：local（真实本地文件铁证，可来自本文件、补充线索文件或同工作区其他前序/上游文件，优先指向事件/定义真实发生的一手原文；sourceRef.path 必须原样填写【原点位置】或只读工具返回的完整绝对路径，严禁自行拼写或截短为相对路径；精确 1-based lineStart..lineEnd 须完整覆盖本卡论断提及的全部关键定义或代码段，不截头去尾，且原文须真正在语义上支撑本卡论断）、concept（前置概念/成立逻辑/心理语用机制/定理）、assumption（基础假设/设计前提）、context（主体背景/语境动机）' +
      (auditEnabled ? '、audit（隐含前提/矛盾）' : '') +
      '。',
    '连线关系 relationToTarget 仅允许：define（定义构成）、prove（证据推导）、context（语境动机）' +
      (auditEnabled ? '、conflict（隐含前提/矛盾）' : '') +
      '。',
    '表达与字数硬上限：全卡坚持“先讲人话、再落术语”，严禁黑话套娃或照搬代码/公式生硬缩写；originSummary 须用两句通俗自然的大白话写完（零先验点明主体、紧邻真实处境与核心作用/张力，尽量控制在 120 字内，宁短勿飙黑话）。boardTitle ≤16字；每节点 label ≤14字、brief35 ≤35字、summary150 ≤150字；edgeLabel ≤10字；每次仅输出 2–5 个紧邻上游节点。',
    '最终回复只输出一个合法的 ```json ... ``` 代码块，不要输出冗长正文。JSON 结构如下：',
    '```json',
    '{',
    '  "boardTitle": "≤16字短标题",',
    '  "originSummary": "≤120字通俗大白话（两句内）：零先验说清主体是谁/干什么、紧邻真实处境与当前选区的核心作用/张力，禁堆代码结构体与未翻译黑话",',
    '  "nodes": [',
    '    {',
    '      "id": "n1",',
    '      "label": "≤14字节点名",',
    '      "kind": "local | concept | assumption | context",',
    '      "brief35": "≤35字一句话核心含义",',
    '      "summary150": "≤150字直觉定义或证据说明",',
    '      "relationToTarget": "define | prove | context",',
    '      "edgeLabel": "≤10字关系短签",',
    '      "sourceRef": { "path": "原样复用原点或工具返回的完整绝对路径(仅local，禁手写相对路径)", "lineStart": 1, "lineEnd": 10, "quote": "≤120字原文片段" }',
    '    }',
    '  ],',
    '  "linksToExisting": [',
    '    { "fromExistingId": "已有节点id", "toNodeId": "新节点或目标id", "relation": "define | prove | context", "label": "≤10字" }',
    '  ]',
    '}',
    '```',
  ].join('\n')
}

function buildCompactBoardSeed(full) {
  if (!full || !full.board) return ''
  const lines = [
    `【已探索证据墙摘要（旧会话已无缝重建，请基于以下墙面继续）】`,
    `原点标题：${full.board.title}`,
    `原点文件：${full.board.originFilePath || '(无)'}${full.board.originLineStart ? `:${full.board.originLineStart}-${full.board.originLineEnd || full.board.originLineStart}` : ''}`,
    `选中原文：${String(full.board.originSelection || '').slice(0, 600)}`,
    '当前墙上节点：',
  ]
  for (const n of full.nodes || []) {
    const loc = n.sourceVerified && n.sourcePath ? ` [${path.basename(n.sourcePath)}:${n.sourceLineStart || 1}]` : ''
    const flag = n.understood ? ' [✓已懂]' : ''
    lines.push(`- (${n.nodeId}) [${n.kind}] ${n.label}${loc}${flag}: ${n.brief35 || n.summary150}`)
  }
  if (Array.isArray(full.edges) && full.edges.length > 0) {
    lines.push('当前连线：')
    for (const e of full.edges) {
      lines.push(`- ${e.fromNodeId} --(${e.relation}:${e.label || ''})--> ${e.toNodeId}`)
    }
  }
  return lines.join('\n')
}

function formatExtraFilesPromptSection(extraPrepared) {
  if (!extraPrepared) return ''
  const parts = []
  if (extraPrepared.inCwdPaths.length > 0) {
    parts.push(
      '用户补充的线索文件（位于当前工作区内，可按需只读查阅）：\n' +
        extraPrepared.inCwdPaths.map((p) => `- ${p}`).join('\n'),
    )
  }
  if (extraPrepared.inlineBlocks.length > 0) {
    parts.push(
      '用户补充的跨目录线索文件内容（只读内联附送）：\n' +
        extraPrepared.inlineBlocks
          .map((b) => `--- FILE: ${b.path}${b.truncated ? ' (已截断至前 64KB)' : ''} ---\n${b.text}\n--- END FILE ---`)
          .join('\n\n'),
    )
  }
  const skipped = Array.isArray(extraPrepared.records)
    ? extraPrepared.records.filter((r) => r && r.mode === 'skipped')
    : []
  if (skipped.length > 0) {
    const reasonText = (reason) => {
      if (reason === 'binary') return '二进制文件（非纯文本，无法内联阅读）'
      if (reason === 'missing') return '文件不存在'
      if (reason === 'not-a-file') return '非普通文件'
      if (reason === 'unreadable') return '读取失败或无权限'
      return reason || '已跳过'
    }
    parts.push(
      '以下用户补充的线索文件已被安全跳过（无法读取正文，请勿编造其内容，必要时可在说明中诚实提示）：\n' +
        skipped.map((r) => `- ${r.path}（原因：${reasonText(r.reason)}）`).join('\n'),
    )
  }
  return parts.join('\n\n')
}

function resolveReadonlyPreset(permissionPresets) {
  if (!permissionPresets || typeof permissionPresets.catalog !== 'function') {
    return { available: false, preset: null, error: '' }
  }
  try {
    const catalog = permissionPresets.catalog()
    const options = catalog && Array.isArray(catalog.options) ? catalog.options : []
    const candidates = []
    for (const opt of options) {
      if (!opt || !opt.value) continue
      let spec = null
      try {
        spec = typeof permissionPresets.resolve === 'function' ? permissionPresets.resolve(opt.value) : null
      } catch {
        spec = null
      }
      if (spec && spec.sandbox === 'read-only') {
        candidates.push({ id: opt.value, sandbox: spec.sandbox, approval: spec.approval || '' })
      }
    }
    const chosen =
      candidates.find((c) => c.approval === 'never') ||
      candidates.find((c) => c.approval === 'auto' || c.approval === 'on-failure') ||
      candidates[0] ||
      null
    return { available: true, preset: chosen, error: '' }
  } catch (error) {
    return {
      available: true,
      preset: null,
      error: String((error && error.message) || error).slice(0, 100),
    }
  }
}

async function applyReadonlyPermissionPreset({ sessionId, controller, permissionPresets, sessions }) {
  if (
    !permissionPresets ||
    typeof permissionPresets.catalog !== 'function' ||
    typeof permissionPresets.set !== 'function'
  ) {
    return { id: '', sandbox: '', approval: '', status: 'unavailable', ok: true }
  }
  const resolved = resolveReadonlyPreset(permissionPresets)
  if (resolved.error) {
    return { id: '', sandbox: '', approval: '', status: `error:${resolved.error}`, ok: false }
  }
  const chosen = resolved.preset
  if (!chosen) {
    return { id: '', sandbox: '', approval: '', status: 'no-readonly-preset', ok: false }
  }
  try {
    let live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : null
    if (!live && controller && typeof controller.resolveAgent === 'function') {
      await controller.resolveAgent(sessionId).catch(() => null)
      live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : null
    }
    if (!live) {
      return {
        id: chosen.id,
        sandbox: chosen.sandbox,
        approval: chosen.approval,
        status: 'skipped-no-live-session',
        ok: false,
      }
    }
    permissionPresets.set(live, chosen.id)
    return { id: chosen.id, sandbox: chosen.sandbox, approval: chosen.approval, status: 'applied', ok: true }
  } catch (error) {
    return {
      id: '',
      sandbox: '',
      approval: '',
      status: `error:${String((error && error.message) || error).slice(0, 100)}`,
      ok: false,
    }
  }
}

function findReadonlyPresetSummary(permissionPresets) {
  const resolved = resolveReadonlyPreset(permissionPresets)
  return resolved.preset ? { id: resolved.preset.id, sandbox: resolved.preset.sandbox } : { id: '', sandbox: '' }
}

export function createUpstreamService(deps = {}) {
  const dataDir = String(deps.dataDir || '').trim()
  const store = deps.store
  const diag = deps.diag
  if (!store || !diag) throw new Error('createUpstreamService: store 和 diag 不能为空')

  const isActive = typeof deps.isActive === 'function' ? deps.isActive : () => true
  const orphanPatrolRegistered =
    typeof deps.orphanPatrolRegistered === 'function' ? deps.orphanPatrolRegistered : () => true
  const archiveSessionById = typeof deps.archiveSessionById === 'function' ? deps.archiveSessionById : async () => {}
  const unarchiveSessionById =
    typeof deps.unarchiveSessionById === 'function' ? deps.unarchiveSessionById : async () => {}
  const disposeDisposableSession =
    typeof deps.disposeDisposableSession === 'function' ? deps.disposeDisposableSession : async () => ({ ok: true })
  const markPurged = typeof deps.markPurged === 'function' ? deps.markPurged : () => {}
  const onSessionListChanged = typeof deps.onSessionListChanged === 'function' ? deps.onSessionListChanged : () => {}
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  const agentPollMs = Math.max(5, Math.round(Number(deps.agentPollMs) || DEFAULT_AGENT_POLL_MS))
  const agentTimeoutMs = Math.max(200, Math.round(Number(deps.agentTimeoutMs) || DEFAULT_AGENT_TIMEOUT_MS))

  const inFlightRuns = new Map() // boardId -> { runId, boardId, sessionId, op, cancelled, suppressedByReset, stageText, toolCalls, startedAt }
  const activeSessionIds = new Set()
  let resetEpoch = 0

  function resolveCwd(workspaceRoot, originFilePath) {
    const ws = String(workspaceRoot || '').trim()
    if (ws) return ws
    const fp = String(originFilePath || '').trim()
    if (fp) return path.dirname(fp)
    return dataDir || process.cwd()
  }

  async function applyModelSpecToSession(controller, sessionId, modelSpec) {
    const parsed = parseModelSpec(modelSpec)
    if (!parsed || !controller) return
    try {
      await selectSessionLocalModel({
        sessionId,
        provider: parsed.provider,
        model: parsed.model,
        reasoningEffort: parsed.reasoningEffort || '',
        agents: () => resolveDep(deps.agents),
        sessionController: controller,
        llm: () => resolveDep(deps.llm),
        signal: makeTimeoutSignal(10000),
      })
    } catch {
      /* best effort; model catalog fallback stays active */
    }
  }

  async function cleanupSession(
    sessionId,
    { reason = 'upstream-cleanup', unregisterStore = true, notify = true } = {},
  ) {
    const sid = String(sessionId || '').trim()
    if (!sid) return false
    activeSessionIds.delete(sid)
    if (unregisterStore) {
      try {
        store.unregisterHiddenSession(sid)
      } catch {
        /* best effort */
      }
    }
    try {
      const disposed = await disposeDisposableSession(sid, {
        reason,
        cancel: true,
        detachAllUserWorkspaces: true,
      })
      const ids = Array.from(
        new Set([sid].concat(Array.isArray(disposed && disposed.cleanedIds) ? disposed.cleanedIds : [])),
      )
      markPurged(ids)
    } catch {
      markPurged([sid])
    }
    if (notify) onSessionListChanged()
    return true
  }

  async function recordDiagRun(fields = {}) {
    const promptText = String(fields.promptText || '')
    const rawReplyText = String(fields.rawReplyText || '')
    const tsStart = Number(fields.tsStart) || now()
    const tsEnd = Number(fields.tsEnd) || now()
    const timings = fields.timingsMs || {}
    await diag.recordRun({
      runId: fields.runId || '',
      op: fields.op || '',
      boardId: fields.boardId || '',
      targetNodeId: fields.targetNodeId || 'origin',
      agentSessionId: fields.agentSessionId || '',
      sessionMode: fields.sessionMode || 'created',
      tsStart,
      tsEnd,
      ok: Boolean(fields.ok),
      error: fields.error || null,
      cwd: fields.cwd || '',
      originFilePath: fields.originFilePath || '',
      originLineStart: fields.originLineStart ?? null,
      originLineEnd: fields.originLineEnd ?? null,
      originSurface: fields.originSurface || 'preview',
      selectionChars: Number(fields.selectionChars) || 0,
      contextBeforeChars: Number(fields.contextBeforeChars) || 0,
      contextAfterChars: Number(fields.contextAfterChars) || 0,
      extraFiles: Array.isArray(fields.extraFiles) ? fields.extraFiles : [],
      auditEnabled: Boolean(fields.auditEnabled),
      modelSpec: fields.modelSpec || '',
      resolvedPermissionPreset: fields.resolvedPermissionPreset || null,
      promptText,
      promptChars: promptText.length,
      events: Array.isArray(fields.events) ? fields.events : [],
      toolCalls: Array.isArray(fields.toolCalls) ? fields.toolCalls : [],
      rawReplyText,
      rawReplyChars: rawReplyText.length,
      specGuard: fields.specGuard ?? null,
      usage: fields.usage || extractRealUsage(null),
      timingsMs: {
        sessionSetup: Number(timings.sessionSetup) || 0,
        agentRun: Number(timings.agentRun) || 0,
        specGuardVerify: Number(timings.specGuardVerify) || 0,
        dbPersist: Number(timings.dbPersist) || 0,
        total: timings.total != null ? Number(timings.total) : Math.max(0, tsEnd - tsStart),
      },
    })
  }

  async function ensureBoardAgentSession({ board, cwd, modelSpec, forceCreate = false }) {
    const controller = resolveDep(deps.sessionController)
    if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      return { ok: false, code: 'no-session-controller', error: '宿主只读 Agent 服务（sessionController）不可用' }
    }

    const existingSid = !forceCreate && board && board.agentSessionId ? String(board.agentSessionId).trim() : ''
    if (existingSid) {
      let failClosedPreset = null
      try {
        if (board.agentArchived) {
          await unarchiveSessionById(existingSid)
        }
        if (typeof controller.state === 'function') {
          await controller.state({ sessionId: existingSid }, makeTimeoutSignal(6000))
        }
        await applyModelSpecToSession(controller, existingSid, modelSpec)
        const preset = await applyReadonlyPermissionPreset({
          sessionId: existingSid,
          controller,
          permissionPresets: resolveDep(deps.permissionPresets),
          sessions: resolveDep(deps.sessions),
        })
        if (!preset.ok) {
          if (preset.status === 'skipped-no-live-session') {
            throw new Error('live-session-missing')
          }
          failClosedPreset = preset
        } else {
          store.registerHiddenSession(existingSid, board.boardId)
          activeSessionIds.add(existingSid)
          return { ok: true, sessionId: existingSid, sessionMode: 'resumed', resolvedPermissionPreset: preset }
        }
      } catch {
        /* old session missing or unrecoverable -> seamlessly rebuild below */
      }
      if (failClosedPreset) {
        return {
          ok: false,
          code: 'readonly-preset-failed',
          error: '未能应用严格只读权限预设，已拦截溯源执行',
          resolvedPermissionPreset: failClosedPreset,
        }
      }
    }

    const created = await controller.create({ cwd }, makeTimeoutSignal(12000))
    const sessionId = String((created && (created.sessionId || created.id)) || '').trim()
    if (!sessionId) {
      return { ok: false, code: 'session-create-failed', error: '创建只读溯源会话失败' }
    }
    const boardId = (board && board.boardId) || ''
    store.registerHiddenSession(sessionId, boardId)
    activeSessionIds.add(sessionId)
    onSessionListChanged()

    await applyModelSpecToSession(controller, sessionId, modelSpec)
    const preset = await applyReadonlyPermissionPreset({
      sessionId,
      controller,
      permissionPresets: resolveDep(deps.permissionPresets),
      sessions: resolveDep(deps.sessions),
    })
    if (!preset.ok) {
      await cleanupSession(sessionId, { reason: 'upstream-readonly-preset-failed' })
      return {
        ok: false,
        code: 'readonly-preset-failed',
        error: '未能应用严格只读权限预设，已拦截溯源执行',
        resolvedPermissionPreset: preset,
      }
    }

    return {
      ok: true,
      sessionId,
      sessionMode: existingSid ? 'rebuilt' : 'created',
      resolvedPermissionPreset: preset,
    }
  }

  async function executeReadonlyPromptTurn({ boardId, sessionId, op, promptText, runId }) {
    const controller = resolveDep(deps.sessionController)
    const flight = {
      runId,
      boardId,
      sessionId,
      op,
      cancelled: false,
      suppressedByReset: false,
      stageText: '正在启动只读溯源侦察…',
      toolCalls: [],
      startedAt: now(),
    }
    inFlightRuns.set(boardId, flight)

    const readEvents = async (maxMessages = 140) => {
      if (!controller || typeof controller.events !== 'function') return []
      try {
        const page = await controller.events(
          { address: { kind: 'session', sessionId }, maxMessages },
          makeTimeoutSignal(12000),
        )
        return page && Array.isArray(page.records)
          ? page.records
          : page && Array.isArray(page.events)
            ? page.events
            : []
      } catch {
        return []
      }
    }

    const beforeRecords = await readEvents(140)
    const beforeCount = beforeRecords.length
    let maxBeforeSeq = 0
    for (const rec of beforeRecords) {
      const s = Number((rec && rec.seq) || (rec && rec.event && rec.event.seq) || 0)
      if (Number.isFinite(s) && s > maxBeforeSeq) maxBeforeSeq = s
    }

    const sliceCurrentTurnRecords = (all) => {
      if (!Array.isArray(all) || all.length === 0) return []
      if (maxBeforeSeq > 0) {
        const bySeq = all.filter((rec) => {
          const s = Number((rec && rec.seq) || (rec && rec.event && rec.event.seq) || 0)
          return Number.isFinite(s) && s > maxBeforeSeq
        })
        if (bySeq.length > 0) return bySeq
      }
      return all.slice(beforeCount)
    }

    const turnStart = now()
    const extraEvents = [{ type: 'turn-start', elapsedMs: 0 }]

    try {
      try {
        await controller.prompt(
          {
            sessionId,
            requestId: `upstream-${runId}`,
            mode: 'queue',
            content: [{ type: 'text', text: promptText }],
          },
          makeTimeoutSignal(20000),
        )
      } catch (promptError) {
        const msg = String((promptError && promptError.message) || promptError || '发送只读指令失败')
        extraEvents.push({ type: 'prompt-error', elapsedMs: now() - turnStart, message: msg.slice(0, 200) })
        return {
          ok: false,
          code: flight.cancelled ? 'cancelled' : 'prompt-failed',
          error: flight.cancelled ? '已取消当前溯流侦察' : msg,
          suppressedByReset: Boolean(flight.suppressedByReset),
          rawReplyText: '',
          toolCalls: [],
          events: extraEvents,
          usage: extractRealUsage(null),
          agentRunMs: now() - turnStart,
        }
      }

      const deadline = now() + agentTimeoutMs
      let sawRunning = false
      let idleTicks = 0
      let pollCount = 0
      let consecutiveErrors = 0
      let errorCode = ''
      let errorMessage = ''

      while (now() < deadline) {
        if (flight.cancelled) {
          await cancelSessionSafe(controller, sessionId, 5000)
          errorCode = 'cancelled'
          errorMessage = '已取消当前溯流侦察'
          extraEvents.push({ type: 'cancelled', elapsedMs: now() - turnStart })
          break
        }

        if (typeof controller.state !== 'function') break
        pollCount += 1
        let st = null
        try {
          st = await controller.state({ sessionId }, makeTimeoutSignal(8000))
          consecutiveErrors = 0
        } catch {
          consecutiveErrors += 1
          if (consecutiveErrors >= 6) {
            errorCode = 'state-poll-failed'
            errorMessage = '轮询只读会话状态失败'
            break
          }
          await sleep(agentPollMs)
          continue
        }

        const pendingInput = normalizePendingInput(st && st.pendingInput)
        if (pendingInput) {
          await cancelSessionSafe(controller, sessionId, 5000)
          errorCode = 'pending-approval'
          errorMessage = '溯源模式为严格只读，已自动拦截需要授权的操作'
          extraEvents.push({
            type: 'pending-input-blocked',
            elapsedMs: now() - turnStart,
            pendingInput,
          })
          break
        }

        const running = Boolean(
          st && (st.running === true || st.busy === true || st.status === 'running' || st.status === 'busy'),
        )
        if (running) {
          sawRunning = true
          idleTicks = 0
          if (pollCount === 1 || pollCount % 2 === 0) {
            const turnRecs = sliceCurrentTurnRecords(await readEvents(140))
            const inspected = inspectTurnRecords(turnRecs, turnStart)
            flight.toolCalls = inspected.toolCalls
            flight.stageText = describeToolLiveStage(inspected.toolCalls)
          }
        } else {
          const turnRecs = sliceCurrentTurnRecords(await readEvents(140))
          const reply = extractTurnAssistantReply(turnRecs)
          const inspected = inspectTurnRecords(turnRecs, turnStart)
          if (reply || inspected.lastErrorEvent || sawRunning) {
            break
          }
          idleTicks += 1
          if (idleTicks >= DEFAULT_IDLE_START_MAX_TICKS) break
        }
        await sleep(agentPollMs)
      }

      if (!errorCode && now() >= deadline) {
        await cancelSessionSafe(controller, sessionId, 5000)
        errorCode = 'timeout'
        errorMessage = '只读溯源侦察超时，请缩小范围或重试'
        extraEvents.push({ type: 'timeout', elapsedMs: now() - turnStart })
      }

      const finalTurnRecords = sliceCurrentTurnRecords(await readEvents(160))
      const inspected = inspectTurnRecords(finalTurnRecords, turnStart)
      const rawReplyText = extractTurnAssistantReply(finalTurnRecords)
      const usage = sumAssistantUsageFromRecords(finalTurnRecords)
      const events = extraEvents.concat(inspected.events)

      if (!errorCode && !rawReplyText && inspected.lastErrorEvent) {
        errorCode = inspected.lastErrorEvent.code || 'agent-error'
        errorMessage = inspected.lastErrorEvent.message || '只读 Agent 执行失败'
      }

      return {
        ok: !errorCode,
        code: errorCode,
        error: errorMessage,
        suppressedByReset: Boolean(flight.suppressedByReset),
        rawReplyText,
        toolCalls: inspected.toolCalls,
        events,
        usage,
        agentRunMs: now() - turnStart,
      }
    } finally {
      if (inFlightRuns.get(boardId) === flight) {
        inFlightRuns.delete(boardId)
      }
    }
  }

  async function listBoards(body = {}) {
    const items = await store.listBoards({
      originFilePath: String(body.originFilePath || ''),
      limit: body.limit,
    })
    return { ok: true, items }
  }

  async function getBoard(body = {}) {
    const boardId = String(body.boardId || '').trim()
    if (!boardId) return { ok: false, error: '缺少 boardId' }
    const full = await store.getBoard(boardId)
    if (!full) return { ok: false, error: '未找到该溯流证据墙' }
    return Object.assign({ ok: true }, full)
  }

  async function startBoard(body = {}) {
    const startEpoch = resetEpoch
    const tsStart = now()
    const runId = `run_${crypto.randomUUID().slice(0, 10)}`
    const boardId = String(body.boardId || '').trim() || `ub_${crypto.randomUUID().slice(0, 10)}`
    const workspaceRoot = String(body.workspaceRoot || '').trim()
    const originFilePath = String(body.originFilePath || '').trim()
    const originFileName =
      String(body.originFileName || '').trim() || (originFilePath ? path.basename(originFilePath) : '选区文本')
    const originLineStart =
      body.originLineStart != null && Number.isFinite(Number(body.originLineStart))
        ? Math.max(1, Math.round(Number(body.originLineStart)))
        : null
    const originLineEnd =
      body.originLineEnd != null && Number.isFinite(Number(body.originLineEnd))
        ? Math.max(originLineStart || 1, Math.round(Number(body.originLineEnd)))
        : originLineStart
    const originSurface = String(body.originSurface || 'preview').trim()
    const rawSelection = String(body.selectedText || body.originSelection || '').trim()
    const selectionTruncated = rawSelection.length > MAX_SELECTION_CHARS
    const selectedText = selectionTruncated
      ? rawSelection.slice(0, MAX_SELECTION_CHARS) + '\n…（超长选区已截断至 6,000 字符）'
      : rawSelection
    const contextBefore = String(body.contextBefore || '').slice(-4000)
    const contextAfter = String(body.contextAfter || '').slice(0, 4000)
    const originPrompt = String(body.originPrompt || body.userQuestion || '')
      .trim()
      .slice(0, 1000)
    const auditEnabled = Boolean(body.auditEnabled)
    const modelSpec = String(body.modelSpec || '').trim()
    const extraFiles = Array.isArray(body.extraFiles) ? body.extraFiles : []
    const cwd = resolveCwd(workspaceRoot, originFilePath)

    const baseDiag = {
      runId,
      op: 'start',
      boardId,
      targetNodeId: 'origin',
      tsStart,
      cwd,
      originFilePath,
      originLineStart,
      originLineEnd,
      originSurface,
      selectionChars: rawSelection.length,
      contextBeforeChars: contextBefore.length,
      contextAfterChars: contextAfter.length,
      auditEnabled,
      modelSpec,
    }

    const tSetup0 = now()
    const extraPrepared = await prepareExtraFiles(extraFiles, cwd)
    const sess = await ensureBoardAgentSession({
      board: { boardId },
      cwd,
      modelSpec,
      forceCreate: true,
    })
    const sessionSetupMs = now() - tSetup0

    if (startEpoch !== resetEpoch) {
      if (sess.ok && sess.sessionId) {
        await cleanupSession(sess.sessionId, { reason: 'upstream-start-reset-race' })
      }
      return { ok: false, code: 'cancelled', error: '已被一键清零中止', boardId }
    }

    if (!sess.ok) {
      await recordDiagRun({
        ...baseDiag,
        agentSessionId: '',
        sessionMode: 'created',
        ok: false,
        error: { code: sess.code, message: sess.error },
        extraFiles: extraPrepared.records,
        resolvedPermissionPreset: sess.resolvedPermissionPreset || null,
        timingsMs: { sessionSetup: sessionSetupMs },
      })
      return { ok: false, code: sess.code, error: sess.error }
    }

    const userSections = [
      '【原点位置】',
      `- 文件名：${originFileName}`,
      `- 绝对路径：${originFilePath || '(无本地文件)'}`,
      `- 工作区根目录：${workspaceRoot || cwd}`,
      `- 行号：${originLineStart ? `${originLineStart}${originLineEnd && originLineEnd !== originLineStart ? `..${originLineEnd}` : ''}` : '(未指定)'}`,
      `- 来源表面：${originSurface}`,
      '',
      '【选中原文】',
      selectedText || '(整文件模糊溯流：请直接从该文件核心逻辑入手)',
    ]
    if (contextBefore) {
      userSections.push('', '【前文约 20 行上下文】', contextBefore)
    }
    if (contextAfter) {
      userSections.push('', '【后文约 20 行上下文】', contextAfter)
    }
    const extraSection = formatExtraFilesPromptSection(extraPrepared)
    if (extraSection) userSections.push('', extraSection)
    userSections.push('', '【用户问题】', originPrompt || '帮我弄懂这段内容，拆解理解它必须依赖的直接上游前置。')

    const promptText = `${buildSystemInstruction(auditEnabled)}\n\n${userSections.join('\n')}`

    let turnRes
    try {
      turnRes = await executeReadonlyPromptTurn({
        boardId,
        sessionId: sess.sessionId,
        op: 'start',
        promptText,
        runId,
      })
    } catch (error) {
      const msg = String((error && error.message) || error || '溯源执行异常')
      if (startEpoch === resetEpoch) {
        await recordDiagRun({
          ...baseDiag,
          agentSessionId: sess.sessionId,
          sessionMode: sess.sessionMode,
          ok: false,
          error: { code: 'agent-exception', message: msg },
          extraFiles: extraPrepared.records,
          resolvedPermissionPreset: sess.resolvedPermissionPreset,
          promptText,
          timingsMs: { sessionSetup: sessionSetupMs },
        })
      }
      await cleanupSession(sess.sessionId, { reason: 'upstream-start-exception' })
      return { ok: false, code: 'agent-exception', error: msg, boardId, agentSessionId: sess.sessionId }
    }

    if (!turnRes.ok) {
      if (!turnRes.suppressedByReset && startEpoch === resetEpoch) {
        await recordDiagRun({
          ...baseDiag,
          agentSessionId: sess.sessionId,
          sessionMode: sess.sessionMode,
          ok: false,
          error: { code: turnRes.code, message: turnRes.error },
          extraFiles: extraPrepared.records,
          resolvedPermissionPreset: sess.resolvedPermissionPreset,
          promptText,
          events: turnRes.events,
          toolCalls: turnRes.toolCalls,
          rawReplyText: turnRes.rawReplyText,
          usage: turnRes.usage,
          timingsMs: { sessionSetup: sessionSetupMs, agentRun: turnRes.agentRunMs },
        })
        await cleanupSession(sess.sessionId, { reason: `upstream-start-${turnRes.code || 'failed'}` })
      } else if (startEpoch !== resetEpoch) {
        await cleanupSession(sess.sessionId, { reason: 'upstream-start-reset-race' })
      }
      return { ok: false, code: turnRes.code, error: turnRes.error, boardId, agentSessionId: sess.sessionId }
    }
    if (startEpoch !== resetEpoch) {
      await cleanupSession(sess.sessionId, { reason: 'upstream-start-reset-race' })
      return { ok: false, code: 'cancelled', error: '已被一键清零中止', boardId }
    }

    const tGuard0 = now()
    const grounded = await validateAndGroundTraceOutput(turnRes.rawReplyText, {
      mode: 'start',
      workspaceRoot: workspaceRoot || cwd,
      originFilePath,
      extraFiles,
      auditEnabled,
      targetNodeId: 'origin',
      targetDepth: 0,
      existingNodeIds: ['origin'],
    })
    const specGuardVerifyMs = now() - tGuard0

    if (startEpoch !== resetEpoch) {
      await cleanupSession(sess.sessionId, { reason: 'upstream-start-reset-race' })
      return { ok: false, code: 'cancelled', error: '已被一键清零中止', boardId }
    }

    const originVerified = Boolean(originFilePath)
    const originNode = {
      nodeId: 'origin',
      label: grounded.boardTitle || originFileName.slice(0, 16) || '当前选区',
      kind: 'origin',
      brief35: clipText(grounded.originSummary || selectedText || originFileName, 40),
      summary150: grounded.originSummary || clipText(selectedText || originFileName, 150),
      sourcePath: originFilePath,
      sourceLineStart: originLineStart,
      sourceLineEnd: originLineEnd,
      sourceQuote: selectedText.slice(0, 140),
      sourceVerified: originVerified,
      depth: 0,
      understood: false,
      expanded: true,
    }

    const tDb0 = now()
    let full
    try {
      full = await store.createBoard({
        boardId,
        title: grounded.boardTitle || originFileName.slice(0, 16) || '溯流证据墙',
        workspaceRoot: workspaceRoot || cwd,
        originFilePath,
        originFileName,
        originLineStart,
        originLineEnd,
        originSurface,
        originSelection: selectedText,
        originPrompt,
        originNodeId: 'origin',
        extraFiles,
        auditEnabled,
        modelSpec,
        agentSessionId: sess.sessionId,
        agentArchived: false,
        viewMode: 'board',
        nodes: [originNode].concat(grounded.nodes),
        edges: grounded.edges,
      })
    } catch (error) {
      const msg = String((error && error.message) || error || '保存证据墙失败')
      if (startEpoch === resetEpoch) {
        await recordDiagRun({
          ...baseDiag,
          agentSessionId: sess.sessionId,
          sessionMode: sess.sessionMode,
          ok: false,
          error: { code: 'db-persist-failed', message: msg },
          extraFiles: extraPrepared.records,
          resolvedPermissionPreset: sess.resolvedPermissionPreset,
          promptText,
          events: turnRes.events,
          toolCalls: turnRes.toolCalls,
          rawReplyText: turnRes.rawReplyText,
          specGuard: grounded.specGuard,
          usage: turnRes.usage,
          timingsMs: {
            sessionSetup: sessionSetupMs,
            agentRun: turnRes.agentRunMs,
            specGuardVerify: specGuardVerifyMs,
          },
        })
      }
      await cleanupSession(sess.sessionId, { reason: 'upstream-start-db-failed' })
      return { ok: false, code: 'db-persist-failed', error: msg, boardId }
    }
    const dbPersistMs = now() - tDb0

    if (startEpoch === resetEpoch) {
      await recordDiagRun({
        ...baseDiag,
        agentSessionId: sess.sessionId,
        sessionMode: sess.sessionMode,
        ok: true,
        error: null,
        extraFiles: extraPrepared.records,
        resolvedPermissionPreset: sess.resolvedPermissionPreset,
        promptText,
        events: turnRes.events,
        toolCalls: turnRes.toolCalls,
        rawReplyText: turnRes.rawReplyText,
        specGuard: grounded.specGuard,
        usage: turnRes.usage,
        timingsMs: {
          sessionSetup: sessionSetupMs,
          agentRun: turnRes.agentRunMs,
          specGuardVerify: specGuardVerifyMs,
          dbPersist: dbPersistMs,
        },
      })
    }

    const verifiedCount = (full.nodes || []).filter((n) => n.nodeId !== 'origin' && n.sourceVerified).length
    return Object.assign({ ok: true, runId, verifiedCount }, full)
  }

  async function expandNode(body = {}) {
    const startEpoch = resetEpoch
    const tsStart = now()
    const runId = `run_${crypto.randomUUID().slice(0, 10)}`
    const boardId = String(body.boardId || '').trim()
    const targetNodeId = String(body.targetNodeId || '').trim()
    const userQuestion = String(body.userQuestion || '')
      .trim()
      .slice(0, 1000)
    if (!boardId || !targetNodeId) return { ok: false, error: '缺少 boardId 或 targetNodeId' }

    const current = await store.getBoard(boardId)
    if (!current) return { ok: false, error: '未找到该溯流证据墙' }
    const targetNode = current.nodes.find((n) => n.nodeId === targetNodeId)
    if (!targetNode) return { ok: false, error: '未找到目标节点' }

    const auditEnabled =
      typeof body.auditEnabled === 'boolean' ? body.auditEnabled : Boolean(current.board.auditEnabled)
    const modelSpec =
      typeof body.modelSpec === 'string' && body.modelSpec.trim() ? body.modelSpec.trim() : current.board.modelSpec
    const cwd = resolveCwd(current.board.workspaceRoot, current.board.originFilePath)

    const baseDiag = {
      runId,
      op: 'expand',
      boardId,
      targetNodeId,
      tsStart,
      cwd,
      originFilePath: current.board.originFilePath,
      originLineStart: current.board.originLineStart,
      originLineEnd: current.board.originLineEnd,
      originSurface: current.board.originSurface,
      selectionChars: current.board.originSelection.length,
      auditEnabled,
      modelSpec,
    }

    const tSetup0 = now()
    const extraPrepared = await prepareExtraFiles(current.board.extraFiles, cwd)
    const sess = await ensureBoardAgentSession({
      board: current.board,
      cwd,
      modelSpec,
    })
    const sessionSetupMs = now() - tSetup0

    if (startEpoch !== resetEpoch) {
      if (sess.ok && sess.sessionMode !== 'resumed' && sess.sessionId) {
        await cleanupSession(sess.sessionId, { reason: 'upstream-expand-reset-race' })
      }
      return { ok: false, code: 'cancelled', error: '已被一键清零中止' }
    }
    if (!sess.ok) {
      await recordDiagRun({
        ...baseDiag,
        agentSessionId: current.board.agentSessionId || '',
        sessionMode: 'resumed',
        ok: false,
        error: { code: sess.code, message: sess.error },
        extraFiles: extraPrepared.records,
        resolvedPermissionPreset: sess.resolvedPermissionPreset || null,
        timingsMs: { sessionSetup: sessionSetupMs },
      })
      return { ok: false, code: sess.code, error: sess.error }
    }

    const prevSessionId = current.board.agentSessionId
    if (sess.sessionId !== prevSessionId || current.board.agentArchived) {
      await store.updateBoard(boardId, { agentSessionId: sess.sessionId, agentArchived: false })
      if (prevSessionId && prevSessionId !== sess.sessionId) {
        await cleanupSession(prevSessionId, { reason: 'upstream-session-rebuilt', unregisterStore: false })
      }
    }

    const existingList = current.nodes.map((n) => `- ${n.nodeId}: ${n.label} (${n.kind})`).join('\n')
    const seedBlock = sess.sessionMode === 'rebuilt' ? buildCompactBoardSeed(current) + '\n\n' : ''
    const extraSection = formatExtraFilesPromptSection(extraPrepared)
    const promptText = [
      buildSystemInstruction(auditEnabled),
      '',
      seedBlock + `【继续向上溯流目标节点】`,
      `- nodeId：${targetNode.nodeId}`,
      `- 节点名：${targetNode.label} (${targetNode.kind})`,
      `- 现有说明：${targetNode.summary150 || targetNode.brief35}`,
      targetNode.sourceVerified && targetNode.sourcePath
        ? `- 原文坐标：${targetNode.sourcePath}:${targetNode.sourceLineStart || 1}-${targetNode.sourceLineEnd || targetNode.sourceLineStart || 1}`
        : '',
      '',
      '【墙上已有节点（可复用 linksToExisting 连线，避免重复造同名节点）】',
      existingList,
      extraSection ? `\n${extraSection}` : '',
      '',
      `【追问/下钻指令】`,
      userQuestion ||
        `请围绕节点「${targetNode.label}」，继续向上拆解理解它所必需的 2–5 个紧邻上游前置节点（本地铁证请先用只读工具核实真实文件路径与行号）。`,
    ]
      .filter((line) => line !== undefined)
      .join('\n')

    const turnRes = await executeReadonlyPromptTurn({
      boardId,
      sessionId: sess.sessionId,
      op: 'expand',
      promptText,
      runId,
    })

    if (!turnRes.ok) {
      if (!turnRes.suppressedByReset && startEpoch === resetEpoch) {
        await recordDiagRun({
          ...baseDiag,
          agentSessionId: sess.sessionId,
          sessionMode: sess.sessionMode,
          ok: false,
          error: { code: turnRes.code, message: turnRes.error },
          extraFiles: extraPrepared.records,
          resolvedPermissionPreset: sess.resolvedPermissionPreset,
          promptText,
          events: turnRes.events,
          toolCalls: turnRes.toolCalls,
          rawReplyText: turnRes.rawReplyText,
          usage: turnRes.usage,
          timingsMs: { sessionSetup: sessionSetupMs, agentRun: turnRes.agentRunMs },
        })
      }
      return { ok: false, code: turnRes.code, error: turnRes.error }
    }
    if (startEpoch !== resetEpoch) {
      return { ok: false, code: 'cancelled', error: '已被一键清零中止' }
    }

    const tGuard0 = now()
    const grounded = await validateAndGroundTraceOutput(turnRes.rawReplyText, {
      mode: 'expand',
      workspaceRoot: cwd,
      originFilePath: current.board.originFilePath,
      extraFiles: current.board.extraFiles,
      auditEnabled,
      targetNodeId,
      targetDepth: targetNode.depth,
      existingNodeIds: current.nodes.map((n) => n.nodeId),
      existingNodes: current.nodes,
    })
    const specGuardVerifyMs = now() - tGuard0

    if (startEpoch !== resetEpoch) {
      return { ok: false, code: 'cancelled', error: '已被一键清零中止' }
    }

    const tDb0 = now()
    await store.updateNode(boardId, targetNodeId, { expanded: true })
    const full = await store.upsertNodesAndEdges(boardId, {
      nodes: grounded.nodes,
      edges: grounded.edges,
    })
    const dbPersistMs = now() - tDb0

    if (startEpoch === resetEpoch) {
      await recordDiagRun({
        ...baseDiag,
        agentSessionId: sess.sessionId,
        sessionMode: sess.sessionMode,
        ok: true,
        error: null,
        extraFiles: extraPrepared.records,
        resolvedPermissionPreset: sess.resolvedPermissionPreset,
        promptText,
        events: turnRes.events,
        toolCalls: turnRes.toolCalls,
        rawReplyText: turnRes.rawReplyText,
        specGuard: grounded.specGuard,
        usage: turnRes.usage,
        timingsMs: {
          sessionSetup: sessionSetupMs,
          agentRun: turnRes.agentRunMs,
          specGuardVerify: specGuardVerifyMs,
          dbPersist: dbPersistMs,
        },
      })
    }

    return Object.assign({ ok: true, runId, addedNodes: grounded.nodes.length }, full)
  }

  async function synthesizeBoard(body = {}) {
    const startEpoch = resetEpoch
    const tsStart = now()
    const runId = `run_${crypto.randomUUID().slice(0, 10)}`
    const boardId = String(body.boardId || '').trim()
    if (!boardId) return { ok: false, error: '缺少 boardId' }
    const current = await store.getBoard(boardId)
    if (!current) return { ok: false, error: '未找到该溯流证据墙' }

    const cwd = resolveCwd(current.board.workspaceRoot, current.board.originFilePath)
    const baseDiag = {
      runId,
      op: 'synthesize',
      boardId,
      targetNodeId: current.board.originNodeId,
      tsStart,
      cwd,
      originFilePath: current.board.originFilePath,
      originLineStart: current.board.originLineStart,
      originLineEnd: current.board.originLineEnd,
      originSurface: current.board.originSurface,
      selectionChars: current.board.originSelection.length,
      auditEnabled: current.board.auditEnabled,
      modelSpec: current.board.modelSpec,
    }

    const tSetup0 = now()
    const sess = await ensureBoardAgentSession({
      board: current.board,
      cwd,
      modelSpec: current.board.modelSpec,
    })
    const sessionSetupMs = now() - tSetup0

    if (startEpoch !== resetEpoch) {
      if (sess.ok && sess.sessionMode !== 'resumed' && sess.sessionId) {
        await cleanupSession(sess.sessionId, { reason: 'upstream-synth-reset-race' })
      }
      return { ok: false, code: 'cancelled', error: '已被一键清零中止' }
    }
    if (!sess.ok) {
      await recordDiagRun({
        ...baseDiag,
        agentSessionId: current.board.agentSessionId || '',
        sessionMode: 'resumed',
        ok: false,
        error: { code: sess.code, message: sess.error },
        resolvedPermissionPreset: sess.resolvedPermissionPreset || null,
        timingsMs: { sessionSetup: sessionSetupMs },
      })
      return { ok: false, code: sess.code, error: sess.error }
    }

    const prevSessionId = current.board.agentSessionId
    if (sess.sessionId !== prevSessionId || current.board.agentArchived) {
      await store.updateBoard(boardId, { agentSessionId: sess.sessionId, agentArchived: false })
      if (prevSessionId && prevSessionId !== sess.sessionId) {
        await cleanupSession(prevSessionId, { reason: 'upstream-session-rebuilt', unregisterStore: false })
      }
    }

    const activeBranchNodes = current.nodes.filter(
      (n) => n.nodeId !== current.board.originNodeId && (n.understood || n.expanded),
    )
    const pathNodes =
      activeBranchNodes.length > 0
        ? activeBranchNodes
        : current.nodes.filter((n) => n.nodeId !== current.board.originNodeId)

    const seedBlock = sess.sessionMode === 'rebuilt' ? buildCompactBoardSeed(current) + '\n\n' : ''
    const promptText = [
      '你是逻辑溯源图谱引擎。请把用户刚才已探索或标记为「✓已懂」的上游支流代回原点，写出一段 ≤200 字的顺流汇合串联总结（口吻清晰直觉：“把刚才补完的 X、Y 代回原点，这一步本质上是……”）。',
      '只输出一个 JSON 对象：`{"synthesisText": "≤200字顺流汇合总结"}`。',
      '',
      seedBlock + `【原点】${current.board.title} — ${current.board.originSelection.slice(0, 400)}`,
      '【已探索/已懂支流节点】',
      pathNodes.map((n) => `- ${n.label}${n.understood ? '(已懂)' : ''}: ${n.summary150 || n.brief35}`).join('\n') ||
        '(暂无上游节点)',
    ].join('\n')

    const turnRes = await executeReadonlyPromptTurn({
      boardId,
      sessionId: sess.sessionId,
      op: 'synthesize',
      promptText,
      runId,
    })
    if (!turnRes.ok) {
      if (!turnRes.suppressedByReset && startEpoch === resetEpoch) {
        await recordDiagRun({
          ...baseDiag,
          agentSessionId: sess.sessionId,
          sessionMode: sess.sessionMode,
          ok: false,
          error: { code: turnRes.code, message: turnRes.error },
          resolvedPermissionPreset: sess.resolvedPermissionPreset,
          promptText,
          events: turnRes.events,
          toolCalls: turnRes.toolCalls,
          rawReplyText: turnRes.rawReplyText,
          usage: turnRes.usage,
          timingsMs: { sessionSetup: sessionSetupMs, agentRun: turnRes.agentRunMs },
        })
      }
      return { ok: false, code: turnRes.code, error: turnRes.error }
    }
    if (startEpoch !== resetEpoch) {
      return { ok: false, code: 'cancelled', error: '已被一键清零中止' }
    }

    const tGuard0 = now()
    const grounded = await validateAndGroundTraceOutput(turnRes.rawReplyText, {
      mode: 'synthesize',
      workspaceRoot: cwd,
      originFilePath: current.board.originFilePath,
    })
    const specGuardVerifyMs = now() - tGuard0

    if (startEpoch !== resetEpoch) {
      return { ok: false, code: 'cancelled', error: '已被一键清零中止' }
    }

    const tDb0 = now()
    const updatedBoard = await store.updateBoard(boardId, { synthesisText: grounded.synthesisText })
    const dbPersistMs = now() - tDb0

    if (startEpoch === resetEpoch) {
      await recordDiagRun({
        ...baseDiag,
        agentSessionId: sess.sessionId,
        sessionMode: sess.sessionMode,
        ok: true,
        error: null,
        resolvedPermissionPreset: sess.resolvedPermissionPreset,
        promptText,
        events: turnRes.events,
        toolCalls: turnRes.toolCalls,
        rawReplyText: turnRes.rawReplyText,
        specGuard: grounded.specGuard,
        usage: turnRes.usage,
        timingsMs: {
          sessionSetup: sessionSetupMs,
          agentRun: turnRes.agentRunMs,
          specGuardVerify: specGuardVerifyMs,
          dbPersist: dbPersistMs,
        },
      })
    }

    return { ok: true, runId, synthesisText: grounded.synthesisText, pathNodes: pathNodes.length, board: updatedBoard }
  }

  async function auditBoard(body = {}) {
    const startEpoch = resetEpoch
    const tsStart = now()
    const runId = `run_${crypto.randomUUID().slice(0, 10)}`
    const boardId = String(body.boardId || '').trim()
    if (!boardId) return { ok: false, error: '缺少 boardId' }
    const current = await store.getBoard(boardId)
    if (!current) return { ok: false, error: '未找到该溯流证据墙' }

    const cwd = resolveCwd(current.board.workspaceRoot, current.board.originFilePath)
    const baseDiag = {
      runId,
      op: 'audit',
      boardId,
      targetNodeId: current.board.originNodeId,
      tsStart,
      cwd,
      originFilePath: current.board.originFilePath,
      originLineStart: current.board.originLineStart,
      originLineEnd: current.board.originLineEnd,
      originSurface: current.board.originSurface,
      selectionChars: current.board.originSelection.length,
      auditEnabled: true,
      modelSpec: current.board.modelSpec,
    }

    const tSetup0 = now()
    const sess = await ensureBoardAgentSession({
      board: current.board,
      cwd,
      modelSpec: current.board.modelSpec,
    })
    const sessionSetupMs = now() - tSetup0

    if (startEpoch !== resetEpoch) {
      if (sess.ok && sess.sessionMode !== 'resumed' && sess.sessionId) {
        await cleanupSession(sess.sessionId, { reason: 'upstream-audit-reset-race' })
      }
      return { ok: false, code: 'cancelled', error: '已被一键清零中止' }
    }
    if (!sess.ok) {
      await recordDiagRun({
        ...baseDiag,
        agentSessionId: current.board.agentSessionId || '',
        sessionMode: 'resumed',
        ok: false,
        error: { code: sess.code, message: sess.error },
        resolvedPermissionPreset: sess.resolvedPermissionPreset || null,
        timingsMs: { sessionSetup: sessionSetupMs },
      })
      return { ok: false, code: sess.code, error: sess.error }
    }

    const prevSessionId = current.board.agentSessionId
    if (sess.sessionId !== prevSessionId || current.board.agentArchived || !current.board.auditEnabled) {
      await store.updateBoard(boardId, { agentSessionId: sess.sessionId, agentArchived: false, auditEnabled: true })
      if (prevSessionId && prevSessionId !== sess.sessionId) {
        await cleanupSession(prevSessionId, { reason: 'upstream-session-rebuilt', unregisterStore: false })
      }
    }

    const promptText = [
      buildSystemInstruction(true),
      '',
      buildCompactBoardSeed(current),
      '',
      '【整墙严谨审计（红线）任务】',
      '请对以上整面证据墙执行一次一致性、隐含前提、概念同一律漂移与逻辑跳步审查。',
      '仅输出新发现的 1–4 个 kind="audit"、relationToTarget="conflict" 审计节点（可附 targetNodeId 指向被审计的已有节点），以及必要的 conflict 红虚线 linksToExisting。不要重复已有节点。',
    ].join('\n')

    const turnRes = await executeReadonlyPromptTurn({
      boardId,
      sessionId: sess.sessionId,
      op: 'audit',
      promptText,
      runId,
    })
    if (!turnRes.ok) {
      if (!turnRes.suppressedByReset && startEpoch === resetEpoch) {
        await recordDiagRun({
          ...baseDiag,
          agentSessionId: sess.sessionId,
          sessionMode: sess.sessionMode,
          ok: false,
          error: { code: turnRes.code, message: turnRes.error },
          resolvedPermissionPreset: sess.resolvedPermissionPreset,
          promptText,
          events: turnRes.events,
          toolCalls: turnRes.toolCalls,
          rawReplyText: turnRes.rawReplyText,
          usage: turnRes.usage,
          timingsMs: { sessionSetup: sessionSetupMs, agentRun: turnRes.agentRunMs },
        })
      }
      return { ok: false, code: turnRes.code, error: turnRes.error }
    }
    if (startEpoch !== resetEpoch) {
      return { ok: false, code: 'cancelled', error: '已被一键清零中止' }
    }

    const tGuard0 = now()
    const grounded = await validateAndGroundTraceOutput(turnRes.rawReplyText, {
      mode: 'audit',
      workspaceRoot: cwd,
      originFilePath: current.board.originFilePath,
      extraFiles: current.board.extraFiles,
      auditEnabled: true,
      targetNodeId: current.board.originNodeId || 'origin',
      targetDepth: 0,
      existingNodeIds: current.nodes.map((n) => n.nodeId),
      existingNodes: current.nodes,
    })
    // Normalize audit nodes & edges so audit filter toggle cleanly hides/shows them.
    const auditNodes = grounded.nodes.map((n) => Object.assign({}, n, { kind: 'audit' }))
    const auditEdges = grounded.edges.map((e) => Object.assign({}, e, { relation: 'conflict', isAudit: true }))
    const specGuardVerifyMs = now() - tGuard0

    if (startEpoch !== resetEpoch) {
      return { ok: false, code: 'cancelled', error: '已被一键清零中止' }
    }

    const tDb0 = now()
    const full = await store.upsertNodesAndEdges(boardId, {
      nodes: auditNodes,
      edges: auditEdges,
    })
    const dbPersistMs = now() - tDb0

    if (startEpoch === resetEpoch) {
      await recordDiagRun({
        ...baseDiag,
        agentSessionId: sess.sessionId,
        sessionMode: sess.sessionMode,
        ok: true,
        error: null,
        resolvedPermissionPreset: sess.resolvedPermissionPreset,
        promptText,
        events: turnRes.events,
        toolCalls: turnRes.toolCalls,
        rawReplyText: turnRes.rawReplyText,
        specGuard: grounded.specGuard,
        usage: turnRes.usage,
        timingsMs: {
          sessionSetup: sessionSetupMs,
          agentRun: turnRes.agentRunMs,
          specGuardVerify: specGuardVerifyMs,
          dbPersist: dbPersistMs,
        },
      })
    }

    return Object.assign({ ok: true, runId, auditNodes: auditNodes.length }, full)
  }

  async function updateBoard(body = {}) {
    const boardId = String(body.boardId || '').trim()
    if (!boardId) return { ok: false, error: '缺少 boardId' }
    const op = String(body.op || 'patch').trim()

    if (op === 'moveNode' || op === 'updateNode') {
      const updated = await store.updateNode(boardId, body.nodeId, {
        posX: body.posX,
        posY: body.posY,
        posManual: body.posManual,
        understood: body.understood,
        expanded: body.expanded,
        collapsedBranch: body.collapsedBranch,
        label: body.label,
      })
      if (!updated) return { ok: false, error: '未找到节点' }
      return { ok: true, node: updated }
    }

    if (op === 'updatePositions' || op === 'autoArrange') {
      const ok = await store.updateNodePositions(boardId, body.positions || [])
      return ok ? { ok: true } : { ok: false, error: '未找到证据墙' }
    }

    if (op === 'deleteNode') {
      const deleted = await store.deleteNode(boardId, body.nodeId)
      if (!deleted) return { ok: false, error: '无法删除原点或不存在的节点' }
      const full = await store.getBoard(boardId)
      return Object.assign({ ok: true }, full)
    }

    const updated = await store.updateBoard(boardId, {
      title: body.title,
      auditEnabled: body.auditEnabled,
      modelSpec: body.modelSpec,
      extraFiles: body.extraFiles,
      viewMode: body.viewMode,
      viewport: body.viewport,
    })
    if (!updated) return { ok: false, error: '未找到证据墙' }
    return { ok: true, board: updated }
  }

  function getStatus(body = {}) {
    const boardId = String(body.boardId || '').trim()
    const flight = boardId ? inFlightRuns.get(boardId) : null
    if (!flight) {
      return { ok: true, boardId, running: false, stageText: '', op: '', elapsedMs: 0, toolCount: 0 }
    }
    return {
      ok: true,
      boardId,
      running: true,
      runId: flight.runId,
      op: flight.op,
      stageText: flight.stageText || '正在只读侦察…',
      elapsedMs: Math.max(0, now() - flight.startedAt),
      toolCount: Array.isArray(flight.toolCalls) ? flight.toolCalls.length : 0,
    }
  }

  async function cancelRun(body = {}) {
    const boardId = String(body.boardId || '').trim()
    const flight = boardId ? inFlightRuns.get(boardId) : null
    if (!flight) return { ok: true, cancelled: false }
    flight.cancelled = true
    const controller = resolveDep(deps.sessionController)
    await cancelSessionSafe(controller, flight.sessionId, 5000)
    return { ok: true, cancelled: true, runId: flight.runId }
  }

  async function closeBoard(body = {}) {
    const boardId = String(body.boardId || '').trim()
    if (!boardId) return { ok: false, error: '缺少 boardId' }
    await cancelRun({ boardId }).catch(() => {})
    const full = await store.getBoard(boardId)
    if (!full) return { ok: true, archived: false }
    const sid = full.board.agentSessionId
    let archived = false
    if (sid) {
      try {
        await archiveSessionById(sid)
        archived = true
      } catch {
        archived = false
      }
      activeSessionIds.delete(sid)
      await store.updateBoard(boardId, { agentArchived: true }).catch(() => {})
    }
    return { ok: true, boardId, archived }
  }

  async function deleteBoard(body = {}) {
    const boardId = String(body.boardId || '').trim()
    if (!boardId) return { ok: false, error: '缺少 boardId' }
    await cancelRun({ boardId }).catch(() => {})
    const res = await store.deleteBoard(boardId)
    if (!res.deleted) return { ok: false, error: '未找到该证据墙' }
    if (res.agentSessionId) {
      await cleanupSession(res.agentSessionId, { reason: 'upstream-board-delete', unregisterStore: false })
    }
    return { ok: true, boardId, deleted: true }
  }

  async function getDiagnostics(body = {}) {
    const data = await diag.getRuns({
      boardId: body.boardId,
      limit: body.limit,
    })
    return Object.assign({ ok: true }, data)
  }

  async function probeDiagnostics(body = {}) {
    const controller = resolveDep(deps.sessionController)
    const permissionPresets = resolveDep(deps.permissionPresets)
    const requiredMethods = ['create', 'prompt', 'state', 'events', 'cancel']
    const presentMethods = controller ? requiredMethods.filter((m) => typeof controller[m] === 'function') : []
    const missingMethods = requiredMethods.filter((m) => !presentMethods.includes(m))
    const readonlyPreset = findReadonlyPresetSummary(permissionPresets)
    const dbStatus = await store.getStats()
    const diagLogStatus = await diag.getLogStatus()

    let cwdCheck = null
    const rawCwd = String(body.cwd || '').trim()
    if (rawCwd) {
      try {
        const st = await fsp.stat(rawCwd)
        cwdCheck = { cwd: rawCwd, exists: true, isDirectory: st.isDirectory(), readable: st.isDirectory() }
      } catch (err) {
        cwdCheck = {
          cwd: rawCwd,
          exists: false,
          isDirectory: false,
          readable: false,
          error: String((err && err.code) || 'ERR'),
        }
      }
    }

    return {
      ok: Boolean(isActive()) && missingMethods.length === 0,
      probedAt: now(),
      componentActive: Boolean(isActive()),
      dbStatus,
      diagLogStatus,
      hostCapabilities: {
        sessionControllerAvailable: Boolean(controller),
        sessionControllerMethods: presentMethods,
        missingMethods,
        readonlyPresetId: readonlyPreset.id,
        readonlyPresetSandbox: readonlyPreset.sandbox,
        orphanPatrolWhitelisted: Boolean(orphanPatrolRegistered()),
      },
      cwdCheck,
    }
  }

  async function resetAll() {
    resetEpoch += 1
    const controller = resolveDep(deps.sessionController)
    const sessionIdsToPurge = new Set(activeSessionIds)

    // 1. Cancel every in-flight run first.
    const flights = Array.from(inFlightRuns.values())
    for (const flight of flights) {
      flight.cancelled = true
      flight.suppressedByReset = true
      if (flight.sessionId) {
        sessionIdsToPurge.add(flight.sessionId)
        await cancelSessionSafe(controller, flight.sessionId, 5000)
      }
    }
    inFlightRuns.clear()

    // 2. Collect all historical & active hidden upstream session IDs and permanently dispose + purge.
    const storedIds = await store.getAllSessionIds().catch(() => [])
    for (const sid of storedIds) {
      if (sid) sessionIdsToPurge.add(sid)
    }

    let purgedSessions = 0
    for (const sid of sessionIdsToPurge) {
      await cleanupSession(sid, { reason: 'upstream-reset-all', unregisterStore: false, notify: false })
      purgedSessions += 1
    }
    activeSessionIds.clear()

    // 3. Wipe all 3 SQLite tables + hidden session index.
    const storeRes = await store.resetAll()

    // 4. Wipe diagnostics.jsonl + rotated backups + memory ring buffer.
    const diagRes = await diag.clearAll()

    onSessionListChanged()
    onLog({
      event: 'upstream-reset-all',
      clearedBoards: storeRes.clearedBoards,
      clearedNodes: storeRes.clearedNodes,
      purgedSessions,
      clearedDiagBytes: diagRes.clearedBytes,
    })

    return {
      ok: true,
      clearedBoards: storeRes.clearedBoards,
      clearedNodes: storeRes.clearedNodes,
      purgedSessions,
      clearedDiagBytes: diagRes.clearedBytes,
    }
  }

  async function dispose() {
    for (const flight of inFlightRuns.values()) {
      flight.cancelled = true
    }
    inFlightRuns.clear()
    activeSessionIds.clear()
  }

  return {
    listBoards,
    getBoard,
    startBoard,
    expandNode,
    synthesizeBoard,
    auditBoard,
    updateBoard,
    getStatus,
    cancelRun,
    closeBoard,
    deleteBoard,
    getDiagnostics,
    probeDiagnostics,
    resetAll,
    getActiveSessionIds: () => Array.from(activeSessionIds),
    dispose,
  }
}

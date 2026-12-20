/**
 * Host-side orchestration service for M9.8 Prism:
 * - Dual-channel LLM routing (`llm.stream` fast lane for Tier 1 only;
 *   one-shot read-only `internal-workspace/prism` Agent session for Tier 2/3)
 * - Strict pre-delete `persistence.flush()` + real `tokenUsage` ledger accounting
 * - `PrismSpecGuard` validation & anti-hallucination filtering
 * - Visibility-gated `fs.watch` (max 16 handles) with Windows handle release
 *   before file mutations (`prepareFileMutation` / `onFilesMutated`)
 *
 * Zero module-level mutable state.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { extractLatestAssistantFullText, resolveSummaryModelSpec } from './card-summary.js'
import { selectSessionLocalModel } from './host-compat.js'
import { internalPrismRunDir } from './internal-workspaces.js'
import {
  DEFAULT_SCAN_LIMITS,
  buildGitTimelineItems,
  estimateTokenBudget,
  extractCommitFileManifest,
  extractGitDiff,
  fetchGitCommitPage,
  isGeneratedOrLockPath,
  readSourceLineRange,
  resolveEffectiveSelection,
  scanDirectoryForPrism,
} from './prism-scanner.js'
import { extractJsonObjectFromModelText } from './prism-spec-guard.js'
import { createBriefingHostLens } from './prism-lenses/briefing.js'
import { createGazetteHostLens } from './prism-lenses/gazette.js'
import { createPrismStore, normalizePrismPathKey } from './prism-store.js'
import { touchMapLru, pruneMapByTtl } from './bounded-map.js'
import { cancelSessionSafe } from './session-cancel.js'

const MAX_GEN_COOLDOWN_KEYS = 500
const GEN_COOLDOWN_TTL_MS = 24 * 60 * 60 * 1000
const MAX_COMPLETED_RUNS = 24
const COMPLETED_RUN_TTL_MS = 15 * 60 * 1000
const MAX_GIT_COMMIT_CACHE = 32
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings-schema.js'

const MAX_VISIBLE_WATCHERS = 16
const WATCH_DEBOUNCE_MS = 250
const AGENT_TIMEOUT_MS = 90000
const STREAM_TIMEOUT_MS = 45000
const DEFAULT_MAX_OUTPUT_TOKENS = 2600
const DEFAULT_AGENT_POLL_MS = 250
const DEFAULT_AGENT_IDLE_START_MAX_TICKS = 20
const MAX_DIAG_RUNS = 30

/**
 * Pure helper computing Prism progress percent (0..100) from stage AND processed file counts.
 */
export function computePrismProgressPercent(state = {}) {
  const stage = String(state.stage || 'scan')
  const totalFiles = Math.max(0, Number(state.totalFiles) || 0)
  const completedFiles = Math.max(0, Number(state.completedFiles) || 0)
  const tier1Done = Math.max(0, Number(state.tier1Done) || 0)
  const readonlyTotal = Math.max(0, Number(state.readonlyTotal) || 0)
  const stagedDone = Math.max(0, Number(state.stagedDone) || 0)
  const readonlyReadDone = Math.max(0, Number(state.readonlyReadDone) || 0)
  const outputChars = Math.max(0, Number(state.outputChars) || 0)
  const pollCount = Math.max(0, Number(state.pollCount) || 0)

  if (stage === 'done') return 100
  if (stage === 'save') return 97
  if (stage === 'guard') return 93
  if (stage === 'scan') return 10
  if (stage === 'read') {
    const ratio = totalFiles > 0 ? Math.min(1, completedFiles / totalFiles) : 1
    return Math.min(54, 12 + Math.round(ratio * 42))
  }
  if (stage === 'stage') {
    const filePart = totalFiles > 0 ? Math.round((Math.min(totalFiles, tier1Done) / totalFiles) * 42) : 36
    const stagePart = readonlyTotal > 0 ? Math.round((Math.min(readonlyTotal, stagedDone) / readonlyTotal) * 6) : 6
    return Math.min(60, 12 + filePart + stagePart)
  }
  if (stage === 'model') {
    const doneFiles = Math.min(Math.max(1, totalFiles), tier1Done + readonlyReadDone)
    const fileRatio = totalFiles > 0 ? Math.min(1, doneFiles / totalFiles) : 0.7
    const filePart = 18 + Math.round(fileRatio * 56)
    const synthBonus =
      state.channel === 'llm.stream'
        ? Math.min(14, Math.floor(outputChars / 110))
        : Math.min(14, Math.floor(pollCount * 0.6))
    return Math.min(88, filePart + synthBonus)
  }
  return 10
}

function extractToolTargetPath(rawArgs) {
  let obj = rawArgs
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (!trimmed) return ''
    try {
      obj = JSON.parse(trimmed)
    } catch {
      const m = /(?:path|file_path|filePath|image_path|imagePath|file|target)\s*[:=]\s*["']([^"']+)["']/i.exec(trimmed)
      return m && m[1] ? m[1].trim() : ''
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ''
  const candidate =
    obj.path || obj.file_path || obj.filePath || obj.image_path || obj.imagePath || obj.file || obj.target || obj.uri
  return typeof candidate === 'string' ? candidate.trim() : ''
}

function clampPositiveInt(value, fallback, min, max) {
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

function resolveDep(dep) {
  return typeof dep === 'function' ? dep() : dep || null
}

function makeTimeoutSignal(ms) {
  try {
    return AbortSignal.timeout(ms)
  } catch {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), ms)
    return ac.signal
  }
}

function sleep(ms) {
  // Never call .unref() on awaited timers (pitfalls.md #32).
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function firstFiniteInt(...candidates) {
  for (const val of candidates) {
    if (val === null || val === undefined || val === '') continue
    const num = Number(val)
    if (Number.isFinite(num) && num >= 0) return Math.round(num)
  }
  return null
}

/**
 * Extract real provider token counts without fabricating defaults or char estimates.
 * Missing fields strictly stay `null`.
 */
export function extractRealUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      uncachedInputTokens: null,
      cacheReadTokens: null,
      outputTokens: null,
      totalTokens: null,
    }
  }
  const src = raw.tokenUsage && typeof raw.tokenUsage === 'object' ? raw.tokenUsage : raw
  const uncachedInputTokens = firstFiniteInt(src.uncachedInputTokens, src.inputTokens, src.promptTokens, src.input)
  const cacheReadTokens = firstFiniteInt(src.cacheReadTokens, src.cachedInputTokens, src.cacheRead)
  const outputTokens = firstFiniteInt(src.outputTokens, src.completionTokens, src.output)
  const explicitTotal = firstFiniteInt(src.totalTokens, src.total)
  const hasAnyBucket = uncachedInputTokens !== null || cacheReadTokens !== null || outputTokens !== null
  const totalTokens =
    explicitTotal !== null
      ? explicitTotal
      : hasAnyBucket
        ? (uncachedInputTokens || 0) + (cacheReadTokens || 0) + (outputTokens || 0)
        : null

  return {
    uncachedInputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens,
  }
}

function deltaTextFromEvent(event) {
  if (!event || typeof event !== 'object') return ''
  if (event.type === 'text-delta' || event.type === 'text' || event.type === 'output_text') {
    if (typeof event.delta === 'string') return event.delta
    if (typeof event.text === 'string') return event.text
    if (typeof event.content === 'string') return event.content
    if (typeof event.value === 'string') return event.value
  }
  if (event.type === 'content_block_delta' && event.delta && typeof event.delta === 'object') {
    if (typeof event.delta.text === 'string') return event.delta.text
  }
  if (event.chunk && typeof event.chunk === 'object') return deltaTextFromEvent(event.chunk)
  if (event.event && typeof event.event === 'object') return deltaTextFromEvent(event.event)
  if (typeof event.delta === 'string' && !event.type) return event.delta
  if (typeof event.text === 'string' && !event.type) return event.text
  return ''
}

function fallbackTextFromStreamChunk(chunk) {
  if (!chunk || typeof chunk !== 'object') return ''
  const msg =
    (chunk.message && typeof chunk.message === 'object' ? chunk.message : null) ||
    (chunk.data && chunk.data.message && typeof chunk.data.message === 'object' ? chunk.data.message : null)
  const content = msg ? msg.content : chunk.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        typeof b === 'string'
          ? b
          : b && (b.type === 'text' || b.type === 'output_text') && typeof b.text === 'string'
            ? b.text
            : '',
      )
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function extractChunkUsage(chunk) {
  if (!chunk || typeof chunk !== 'object') return null
  if (chunk.usage && typeof chunk.usage === 'object') return chunk.usage
  if (chunk.tokenUsage && typeof chunk.tokenUsage === 'object') return chunk.tokenUsage
  if (chunk.message && chunk.message.usage && typeof chunk.message.usage === 'object') return chunk.message.usage
  if (chunk.data && chunk.data.usage && typeof chunk.data.usage === 'object') return chunk.data.usage
  if (chunk.chunk && typeof chunk.chunk === 'object') return extractChunkUsage(chunk.chunk)
  if (chunk.event && typeof chunk.event === 'object') return extractChunkUsage(chunk.event)
  return null
}

function isErrorFinish(event) {
  if (!event || typeof event !== 'object') return null
  if (event.type === 'error') {
    if (typeof event.error === 'string' && event.error) return event.error
    if (event.error && typeof event.error === 'object') {
      return String(event.error.code || event.error.message || 'llm-error')
    }
    return String(event.code || event.message || 'llm-error')
  }
  if (event.type === 'finish') {
    const reason = event.reason && typeof event.reason === 'object' ? event.reason : null
    if (reason && reason.kind === 'error') return String(reason.code || reason.message || 'llm-finish-error')
  }
  if (event.chunk && typeof event.chunk === 'object') return isErrorFinish(event.chunk)
  return null
}

/**
 * Normalize `sessionController.state().pendingInput`.
 * Real DSH Host returns `pendingInput` as an Array (`[]` when idle/no approvals!).
 */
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

function extractFinalAssistantReply(page, jsonScorer = null) {
  const records =
    page && Array.isArray(page.records) ? page.records : page && Array.isArray(page.events) ? page.events : []
  if (records.length === 0) return { text: '', seq: null }

  const candidates = []
  const seenTexts = new Set()
  const pushCandidate = (text, seq) => {
    const cleaned = String(text == null ? '' : text).trim()
    if (!cleaned || seenTexts.has(cleaned)) return
    seenTexts.add(cleaned)
    candidates.push({ text: cleaned, seq: seq ?? null })
  }

  const primary = extractLatestAssistantFullText(records)
  if (primary && primary.text && primary.text.trim()) {
    pushCandidate(primary.text, primary.seq)
  }
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i]
    const ev = rec && rec.event && typeof rec.event === 'object' ? rec.event : rec
    if (!ev || ev.type !== 'assistant/message') continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : null
    if (!data) continue
    const msg = data.message && typeof data.message === 'object' ? data.message : null
    const content = msg ? msg.content : data.content
    const text = extractTextFromMessageContent(content)
    if (text) {
      const rawSeq = ev.seq !== undefined && ev.seq !== null ? ev.seq : rec && rec.seq
      const seq = typeof rawSeq === 'number' && Number.isFinite(rawSeq) ? rawSeq : null
      pushCandidate(text, seq)
    }
  }
  if (candidates.length === 0) return { text: '', seq: null }
  const extractOpts = typeof jsonScorer === 'function' ? { scorer: jsonScorer } : undefined
  if (typeof jsonScorer === 'function') {
    let bestCand = null
    let bestScore = -1
    for (const cand of candidates) {
      const parsed = extractJsonObjectFromModelText(cand.text, extractOpts)
      if (!parsed) continue
      const sc = jsonScorer(parsed)
      if (sc > bestScore) {
        bestScore = sc
        bestCand = cand
      }
    }
    if (bestCand && bestScore > 0) return bestCand
  }
  for (const cand of candidates) {
    if (extractJsonObjectFromModelText(cand.text, extractOpts)) return cand
  }
  return candidates[0]
}

function inspectSessionRecords(records) {
  const list = Array.isArray(records) ? records : []
  const eventTypeCounts = {}
  const toolCalls = []
  let assistantMessageCount = 0
  let lastErrorEvent = null

  for (const rec of list) {
    const ev = rec && rec.event && typeof rec.event === 'object' ? rec.event : rec
    if (!ev || typeof ev !== 'object') continue
    const type = String(ev.type || 'unknown')
    eventTypeCounts[type] = (eventTypeCounts[type] || 0) + 1
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {}

    if (type === 'assistant/message') {
      assistantMessageCount += 1
      const msg = data.message && typeof data.message === 'object' ? data.message : {}
      const stopReason = String(msg.stopReason || data.stopReason || '')
      const msgErr = msg.errorMessage || msg.error || data.error
      if (stopReason === 'error' || msgErr) {
        const rawErr =
          typeof msgErr === 'string'
            ? msgErr
            : msgErr && typeof msgErr === 'object'
              ? String(msgErr.message || msgErr.code || 'assistant-error')
              : 'assistant-stop-error'
        lastErrorEvent = { type, code: 'assistant-error', message: rawErr.slice(0, 240) }
      }
      if (Array.isArray(msg.content)) {
        for (const blk of msg.content) {
          if (!blk || typeof blk !== 'object') continue
          if (blk.type === 'toolCall' || blk.type === 'tool_use' || blk.type === 'tool-call') {
            if (toolCalls.length < 20) {
              toolCalls.push({
                name: String(blk.name || 'tool'),
                targetPath: extractToolTargetPath(blk.arguments ?? blk.input ?? blk.args),
                isError: false,
                finished: false,
                snippet: '',
              })
            }
          }
        }
      }
    } else if (type === 'tool/call') {
      if (toolCalls.length < 20) {
        toolCalls.push({
          name: String(data.name || 'tool'),
          targetPath: extractToolTargetPath(data.arguments ?? data.input ?? data.args ?? data.path ?? data.filePath),
          isError: false,
          finished: false,
          snippet: '',
        })
      }
    } else if (type === 'tool/result') {
      const msg = data.message && typeof data.message === 'object' ? data.message : {}
      const isErr = msg.isError === true || Boolean(data.error)
      const snippet = extractTextFromMessageContent(msg.content || data.content || data.error).slice(0, 140)
      if (toolCalls.length > 0) {
        const lastTool = toolCalls[toolCalls.length - 1]
        lastTool.isError = isErr
        lastTool.finished = true
        if (snippet) lastTool.snippet = snippet
      } else if (toolCalls.length < 20) {
        toolCalls.push({
          name: String(data.name || 'tool'),
          targetPath: '',
          isError: isErr,
          finished: true,
          snippet,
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
    recordCount: list.length,
    eventTypeCounts,
    assistantMessageCount,
    toolCalls,
    lastErrorEvent,
  }
}

function sanitizeStageName(relPath, index) {
  const base = path.basename(String(relPath || `file_${index}`))
  const clean = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || `file_${index}`
  return `${String(index + 1).padStart(2, '0')}_${clean}`
}

async function stageReadonlyTargets(readonlyTargets, runDir) {
  const stagedTargets = []
  const stagedNotes = []
  if (!Array.isArray(readonlyTargets) || readonlyTargets.length === 0) {
    return { stagedTargets, stagedNotes }
  }
  const inDir = path.join(runDir, 'in')
  await fsp.mkdir(inDir, { recursive: true })
  for (let idx = 0; idx < readonlyTargets.length; idx += 1) {
    const file = readonlyTargets[idx]
    if (!file || !file.absPath) continue
    const stageName = sanitizeStageName(file.relPath, idx)
    const destPath = path.join(inDir, stageName)
    let stagedPath = file.absPath
    let staged = false
    let stageError = ''
    try {
      await fsp.copyFile(file.absPath, destPath)
      stagedPath = destPath
      staged = true
    } catch (error) {
      stageError = String((error && error.message) || error).slice(0, 140)
      stagedNotes.push(`${file.relPath}: staging fallback (${stageError})`)
    }
    stagedTargets.push(
      Object.assign({}, file, {
        stagedPath,
        staged,
        ...(stageError ? { stageError } : {}),
      }),
    )
  }
  return { stagedTargets, stagedNotes }
}

async function applyReadonlyPermissionPreset({ sessionId, controller, permissionPresets, sessions, trace }) {
  if (
    !permissionPresets ||
    typeof permissionPresets.catalog !== 'function' ||
    typeof permissionPresets.set !== 'function'
  ) {
    trace.permissionPreset = 'unavailable'
    return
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
        candidates.push({ value: opt.value, approval: spec.approval || '' })
      }
    }
    const chosen =
      candidates.find((c) => c.approval === 'never') ||
      candidates.find((c) => c.approval === 'auto' || c.approval === 'on-failure') ||
      candidates[0] ||
      null
    if (!chosen) {
      trace.permissionPreset = 'no-readonly-preset'
      return
    }
    let live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : null
    if (!live && controller && typeof controller.resolveAgent === 'function') {
      await controller.resolveAgent(sessionId).catch(() => null)
      live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : null
    }
    if (!live) {
      trace.permissionPreset = `skipped-no-live-session(${chosen.value})`
      return
    }
    permissionPresets.set(live, chosen.value)
    trace.permissionPreset = chosen.value
  } catch (error) {
    trace.permissionPreset = `error:${String((error && error.message) || error).slice(0, 120)}`
  }
}

function sumAssistantEventUsage(records) {
  if (!Array.isArray(records) || records.length === 0) return null
  let found = false
  let uncached = 0
  let hasUncached = false
  let cacheRead = 0
  let hasCacheRead = false
  let output = 0
  let hasOutput = false
  let total = 0
  let hasTotal = false

  for (const rec of records) {
    const ev = rec && rec.event && typeof rec.event === 'object' ? rec.event : rec
    if (!ev || ev.type !== 'assistant/message') continue
    const usage = ev.data && ev.data.usage && typeof ev.data.usage === 'object' ? ev.data.usage : null
    if (!usage) continue
    found = true
    const parsed = extractRealUsage(usage)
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
  if (!found) return null
  return {
    uncachedInputTokens: hasUncached ? uncached : null,
    cacheReadTokens: hasCacheRead ? cacheRead : null,
    outputTokens: hasOutput ? output : null,
    totalTokens: hasTotal ? total : null,
  }
}

function parsePrismModelSpec(raw) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return { modelValue: '', effort: '' }
  const atIdx = trimmed.lastIndexOf('@')
  if (atIdx > 0 && atIdx < trimmed.length - 1) {
    return {
      modelValue: trimmed.slice(0, atIdx).trim(),
      effort: trimmed.slice(atIdx + 1).trim(),
    }
  }
  return { modelValue: trimmed, effort: '' }
}

/**
 * Resolve effective model spec string for a lens with deterministic precedence:
 * request > folder.lensModels[lensId] > folder.modelSpec > global.lensModels[lensId] > global.modelSpec > ''
 */
export function resolveEffectiveModelSpecString({
  requestModelSpec = '',
  lensId = 'briefing',
  folderConfig = null,
  globalSettings = null,
} = {}) {
  const cleanLens =
    String(lensId || 'briefing')
      .trim()
      .toLowerCase() || 'briefing'
  const pick = (val) => (typeof val === 'string' && val.trim() ? val.trim() : '')
  const req = pick(requestModelSpec)
  if (req) return req
  const folderLens = pick(folderConfig && folderConfig.lensModels && folderConfig.lensModels[cleanLens])
  if (folderLens) return folderLens
  const folderCommon = pick(folderConfig && folderConfig.modelSpec)
  if (folderCommon) return folderCommon
  const globalLens = pick(globalSettings && globalSettings.lensModels && globalSettings.lensModels[cleanLens])
  if (globalLens) return globalLens
  return pick(globalSettings && globalSettings.modelSpec)
}

function normalizeLensId(raw, fallback = 'briefing') {
  const clean = String(raw == null ? '' : raw)
    .trim()
    .toLowerCase()
  return /^[a-z0-9_-]{1,32}$/.test(clean) ? clean : fallback
}

export function createPrismService(deps = {}) {
  const dataDir = String(deps.dataDir || '').trim()
  if (!dataDir) throw new Error('createPrismService: dataDir 不能为空')

  const isActive = typeof deps.isActive === 'function' ? deps.isActive : () => true
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const loadSettings =
    typeof deps.readSettings === 'function' ? deps.readSettings : async () => sanitizeSettings(DEFAULT_SETTINGS)
  const agentPollMs = clampPositiveInt(deps.agentPollMs, DEFAULT_AGENT_POLL_MS, 1, 5000)
  const agentIdleStartMaxTicks = clampPositiveInt(
    deps.agentIdleStartMaxTicks,
    DEFAULT_AGENT_IDLE_START_MAX_TICKS,
    2,
    120,
  )
  const agentTimeoutMs = clampPositiveInt(deps.agentTimeoutMs, AGENT_TIMEOUT_MS, 50, 300000)
  const capStepTimeoutMs = Boolean(
    deps.capStepTimeoutMs === true || (deps.agentTimeoutMs !== undefined && agentTimeoutMs < 10000),
  )

  const store =
    deps.store ||
    createPrismStore({
      dataDir,
      getCacheDir: deps.getCacheDir,
      sqlLoader: deps.sqlLoader,
      now,
      onLog,
    })

  const watchers = new Map() // pathKey -> { rawPath, watcher, debounceTimer }
  const dirtyKeys = new Set()
  const lastGenAtByKey = new Map()
  const inFlightKeys = new Set()
  const activeRuns = new Map() // `${pathKey}::${lensId}` -> live progress snapshot
  const completedRuns = new Map() // runId -> { runId, flightKey, pathKey, lensId, mode, status, result, progress, finishedAt }
  const latestCompletedRunByFlight = new Map() // flightKey -> runId
  const cancelledFlightKeys = new Set()
  const gitCommitCache = new Map() // `${pathKey}::${headSha}` -> { pathKey, headSha, commits, hasMoreCommits, updatedAt }

  function gitCacheKey(pathKey, headSha) {
    const pk = String(pathKey || '').trim()
    const sha = String(headSha || '')
      .trim()
      .toLowerCase()
    return pk && sha ? `${pk}::${sha}` : ''
  }

  function clearGitCommitCacheForPath(pathKey) {
    if (!pathKey) return
    const prefix = `${pathKey}::`
    for (const key of Array.from(gitCommitCache.keys())) {
      if (key.startsWith(prefix)) gitCommitCache.delete(key)
    }
  }

  function mergeDedupeCommits(existing = [], incoming = [], hardCap = DEFAULT_SCAN_LIMITS.maxGitTimelineCommitsHard) {
    const out = []
    const seen = new Set()
    for (const c of [].concat(existing || [], incoming || [])) {
      if (!c || !c.hash) continue
      const k = String(c.hash).trim().toLowerCase()
      if (!k || seen.has(k)) continue
      seen.add(k)
      out.push(c)
      if (out.length >= hardCap) break
    }
    return out
  }

  function buildGitCacheHooks(pathKey) {
    return {
      resolveCachedCommits: ({ headSha, maxCommits }) => {
        const key = gitCacheKey(pathKey, headSha)
        if (!key) return null
        const hit = gitCommitCache.get(key)
        if (!hit || !Array.isArray(hit.commits)) return null
        if (hit.commits.length >= maxCommits || hit.hasMoreCommits === false) {
          // Refresh LRU position on hit
          touchMapLru(gitCommitCache, key, hit, MAX_GIT_COMMIT_CACHE)
          return { commits: hit.commits, hasMoreCommits: Boolean(hit.hasMoreCommits) }
        }
        return null
      },
      onCommitsLoaded: ({ headSha, commits, hasMoreCommits }) => {
        const key = gitCacheKey(pathKey, headSha)
        if (!key || !Array.isArray(commits)) return
        // Remove older HEAD entries for the same directory so cache slots stay fresh
        clearGitCommitCacheForPath(pathKey)
        touchMapLru(
          gitCommitCache,
          key,
          {
            pathKey,
            headSha: String(headSha).trim(),
            commits: commits.slice(0, DEFAULT_SCAN_LIMITS.maxGitTimelineCommitsHard),
            hasMoreCommits: Boolean(hasMoreCommits),
            updatedAt: now(),
          },
          MAX_GIT_COMMIT_CACHE,
        )
      },
    }
  }

  function cloneProgressSnapshot(live) {
    if (!live || typeof live !== 'object') return null
    return Object.assign({}, live, {
      activeFile: live.activeFile ? Object.assign({}, live.activeFile) : null,
      storyStatuses: Array.isArray(live.storyStatuses) ? live.storyStatuses.map((s) => Object.assign({}, s)) : [],
      completedStoryEvents: Array.isArray(live.completedStoryEvents)
        ? live.completedStoryEvents.map((ev) => Object.assign({}, ev))
        : [],
      files: Array.isArray(live.files) ? live.files.map((f) => Object.assign({}, f)) : [],
      toolCalls: Array.isArray(live.toolCalls) ? live.toolCalls.map((t) => Object.assign({}, t)) : [],
    })
  }

  function recordCompletedRun({ runId, flightKey, pathKey, lensId, mode, status, result, progress }) {
    if (!runId) return
    const finishedAt = now()
    pruneMapByTtl(completedRuns, finishedAt, COMPLETED_RUN_TTL_MS, (entry) => entry && entry.finishedAt)
    touchMapLru(
      completedRuns,
      runId,
      {
        runId,
        flightKey,
        pathKey,
        lensId,
        mode,
        status,
        result,
        progress: cloneProgressSnapshot(progress),
        finishedAt,
      },
      MAX_COMPLETED_RUNS,
    )
    if (flightKey) {
      latestCompletedRunByFlight.set(flightKey, runId)
      for (const [fk, rid] of latestCompletedRunByFlight.entries()) {
        if (!completedRuns.has(rid)) latestCompletedRunByFlight.delete(fk)
      }
    }
  }
  const activeSessionsByFlight = new Map() // flightKey -> Set<sessionId>
  const activeAbortControllersByFlight = new Map() // flightKey -> Set<AbortController>
  const activeAgentSessionIds = new Set()
  const diagRuns = []
  const hostLenses = new Map()
  let visibleRawPaths = new Map() // pathKey -> rawPath
  let lastModelCatalogError = ''
  let startupPrismTrimDone = false
  let startupPrismTrimInFlight = null
  let disposed = false

  function hasReadonlyAgent() {
    const controller = resolveDep(deps.sessionController)
    return Boolean(controller && typeof controller.create === 'function' && typeof controller.prompt === 'function')
  }

  function isFlightCancelled(flightKey) {
    return Boolean(disposed || (flightKey && cancelledFlightKeys.has(flightKey)))
  }

  function registerFlightSession(flightKey, sessionId) {
    if (!flightKey || !sessionId) return
    let set = activeSessionsByFlight.get(flightKey)
    if (!set) {
      set = new Set()
      activeSessionsByFlight.set(flightKey, set)
    }
    set.add(sessionId)
  }

  function unregisterFlightSession(flightKey, sessionId) {
    if (!flightKey || !sessionId) return
    const set = activeSessionsByFlight.get(flightKey)
    if (!set) return
    set.delete(sessionId)
    if (set.size === 0) activeSessionsByFlight.delete(flightKey)
  }

  function registerFlightAbortController(flightKey, ac) {
    if (!flightKey || !ac) return
    let set = activeAbortControllersByFlight.get(flightKey)
    if (!set) {
      set = new Set()
      activeAbortControllersByFlight.set(flightKey, set)
    }
    set.add(ac)
  }

  function unregisterFlightAbortController(flightKey, ac) {
    if (!flightKey || !ac) return
    const set = activeAbortControllersByFlight.get(flightKey)
    if (!set) return
    set.delete(ac)
    if (set.size === 0) activeAbortControllersByFlight.delete(flightKey)
  }

  function registerHostLens(lensModule) {
    if (!lensModule || !lensModule.id) return
    hostLenses.set(normalizeLensId(lensModule.id), lensModule)
  }

  registerHostLens(createBriefingHostLens({ store }))
  registerHostLens(
    createGazetteHostLens({
      store,
      officeToPdf: deps.officeToPdf,
      renderPdfPreview: deps.renderPdfPreview,
      readImageThumb: deps.readImageThumb,
    }),
  )
  if (Array.isArray(deps.extraHostLenses)) {
    for (const extra of deps.extraHostLenses) registerHostLens(extra)
  }

  function recordDiagnosticRun(trace) {
    if (!trace) return
    diagRuns.unshift(trace)
    if (diagRuns.length > MAX_DIAG_RUNS) {
      diagRuns.length = MAX_DIAG_RUNS
    }
  }

  function pushStep(runTrace, step, status, detail = '') {
    if (!runTrace || !Array.isArray(runTrace.steps)) return
    runTrace.steps.push({
      at: now(),
      step,
      status,
      detail: String(detail || '').slice(0, 240),
    })
  }

  function disabledReply() {
    return { ok: false, disabled: true, error: '棱镜组件未启用' }
  }

  function clearWatcher(pathKey) {
    const rec = watchers.get(pathKey)
    if (!rec) return
    if (rec.debounceTimer) clearTimeout(rec.debounceTimer)
    try {
      rec.watcher.close()
    } catch {
      /* ignore close error */
    }
    watchers.delete(pathKey)
  }

  function clearAllWatchers() {
    for (const key of Array.from(watchers.keys())) clearWatcher(key)
  }

  async function resolveModelSpec(input = null) {
    const isOpts =
      input &&
      typeof input === 'object' &&
      (Object.prototype.hasOwnProperty.call(input, 'lensId') ||
        Object.prototype.hasOwnProperty.call(input, 'config') ||
        Object.prototype.hasOwnProperty.call(input, 'requestModelSpec'))
    const config = isOpts ? input.config || null : input
    const lensId = isOpts ? normalizeLensId(input.lensId, 'briefing') : 'briefing'
    const requestModelSpec = isOpts ? String(input.requestModelSpec || '').trim() : ''

    const settings = await loadSettings().catch(() => sanitizeSettings(DEFAULT_SETTINGS))
    const settingsAi = Object.assign({}, (settings && settings.ai) || {})
    const globalSettings =
      typeof store.getGlobalSettings === 'function'
        ? await store.getGlobalSettings().catch(() => ({ modelSpec: '', lensModels: {} }))
        : { modelSpec: '', lensModels: {} }
    const configuredSpec = resolveEffectiveModelSpecString({
      requestModelSpec,
      lensId,
      folderConfig: config,
      globalSettings,
    })
    if (configuredSpec) {
      const parsed = parsePrismModelSpec(configuredSpec)
      if (parsed.modelValue) {
        settingsAi.summaryModel = parsed.modelValue
        settingsAi.summaryEffort = parsed.effort
      }
    }
    const modelController = resolveDep(deps.modelController)
    const controller = resolveDep(deps.sessionController)
    let catalog = null
    lastModelCatalogError = ''
    if (modelController && typeof modelController.catalog === 'function') {
      try {
        catalog = await modelController.catalog()
      } catch (err) {
        lastModelCatalogError = String((err && err.message) || err).slice(0, 160)
        catalog = null
      }
    } else if (controller && typeof controller.modelCatalog === 'function') {
      try {
        catalog = await controller.modelCatalog()
      } catch (err1) {
        try {
          catalog = await controller.modelCatalog({}, makeTimeoutSignal(8000))
        } catch (err2) {
          lastModelCatalogError = String((err2 && err2.message) || (err1 && err1.message) || err2 || err1).slice(0, 160)
          catalog = null
        }
      }
    } else if (controller && typeof controller.catalog === 'function') {
      try {
        catalog = await controller.catalog(makeTimeoutSignal(4000))
      } catch (err) {
        lastModelCatalogError = String((err && err.message) || err).slice(0, 160)
        catalog = null
      }
    }
    return resolveSummaryModelSpec(settingsAi, catalog)
  }

  async function runAutoRefreshIfEligible(pathKey, rawPath) {
    if (disposed || !isActive()) return
    if (!visibleRawPaths.has(pathKey)) return
    const cfg = await store.getFolderConfig(rawPath).catch(() => null)
    if (!cfg || !cfg.autoRefresh) return
    const activeLens = normalizeLensId(cfg.activeLensId, 'briefing')
    if (activeLens !== 'briefing') return
    if (inFlightKeys.has(`${pathKey}::${activeLens}`)) return
    const cooldownMs = Math.max(15000, (Number(cfg.cooldownSec) || 180) * 1000)
    const lastAt = lastGenAtByKey.get(`${pathKey}::${activeLens}`) || lastGenAtByKey.get(pathKey) || 0
    if (now() - lastAt < cooldownMs) return
    await generate({ path: rawPath, lensId: activeLens, trigger: 'auto' }).catch(() => {})
  }

  function ensureWatcher(rawPath) {
    const pathKey = normalizePrismPathKey(rawPath)
    if (!pathKey || watchers.has(pathKey) || watchers.size >= MAX_VISIBLE_WATCHERS) return
    try {
      const watcher = fs.watch(rawPath, { persistent: false }, () => {
        const rec = watchers.get(pathKey)
        if (!rec) return
        if (rec.debounceTimer) clearTimeout(rec.debounceTimer)
        rec.debounceTimer = setTimeout(() => {
          rec.debounceTimer = 0
          dirtyKeys.add(pathKey)
          runAutoRefreshIfEligible(pathKey, rawPath).catch(() => {})
        }, WATCH_DEBOUNCE_MS)
      })
      watcher.on('error', () => clearWatcher(pathKey))
      watchers.set(pathKey, { rawPath, watcher, debounceTimer: 0 })
    } catch {
      /* path may not exist or watch unsupported */
    }
  }

  async function syncVisibleWatchers(visiblePaths = []) {
    if (!isActive() || disposed) {
      clearAllWatchers()
      visibleRawPaths = new Map()
      return
    }
    const nextMap = new Map()
    for (const p of Array.isArray(visiblePaths) ? visiblePaths : []) {
      const raw = String(p || '').trim()
      const key = normalizePrismPathKey(raw)
      if (key && !nextMap.has(key)) nextMap.set(key, raw)
    }
    visibleRawPaths = nextMap
    for (const existingKey of Array.from(watchers.keys())) {
      if (!visibleRawPaths.has(existingKey)) clearWatcher(existingKey)
    }
    for (const [key, raw] of nextMap.entries()) {
      if (watchers.size >= MAX_VISIBLE_WATCHERS) break
      const cfg = await store.getFolderConfig(raw).catch(() => null)
      const cached = await store.getCachedBriefing(raw).catch(() => null)
      if (cfg || cached) ensureWatcher(raw)
    }
  }

  async function prepareFileMutation(paths = []) {
    const targets = (Array.isArray(paths) ? paths : [paths]).map(normalizePrismPathKey).filter(Boolean)
    if (targets.length === 0) return
    for (const watchedKey of Array.from(watchers.keys())) {
      for (const targetKey of targets) {
        const prefix = targetKey.endsWith('/') ? targetKey : targetKey + '/'
        const watchPrefix = watchedKey.endsWith('/') ? watchedKey : watchedKey + '/'
        if (watchedKey === targetKey || watchedKey.startsWith(prefix) || targetKey.startsWith(watchPrefix)) {
          clearWatcher(watchedKey)
          break
        }
      }
    }
  }

  async function relocatePaths(moves = []) {
    if (!isActive()) return { ok: false, disabled: true, updated: 0 }
    return store.relocatePaths(moves)
  }

  async function onFilesMutated(detail = {}) {
    const moved = Array.isArray(detail.moved) ? detail.moved : []
    if (moved.length > 0) {
      await relocatePaths(moved).catch(() => {})
      for (const item of moved) {
        if (!item || !item.from || !item.to) continue
        const fromKey = normalizePrismPathKey(item.from)
        const toKey = normalizePrismPathKey(item.to)
        if (fromKey && toKey && visibleRawPaths.has(fromKey)) {
          visibleRawPaths.delete(fromKey)
          visibleRawPaths.set(toKey, item.to)
        }
      }
    }
    const visibleRaw = Array.from(visibleRawPaths.values())
    if (visibleRaw.length > 0) {
      await syncVisibleWatchers(visibleRaw).catch(() => {})
    }
  }

  async function getAutoEnterKeys() {
    return typeof store.listAutoEnterPathKeys === 'function' ? await store.listAutoEnterPathKeys().catch(() => []) : []
  }

  async function getAutoEnterDisabledKeys() {
    return typeof store.listAutoEnterDisabledPathKeys === 'function'
      ? await store.listAutoEnterDisabledPathKeys().catch(() => [])
      : []
  }

  async function maybeRunStartupSessionTrim() {
    if (disposed || !isActive() || startupPrismTrimDone) return
    const iw = deps.internalWorkspaces
    if (!iw || typeof iw.archiveAndTrimSessions !== 'function') {
      startupPrismTrimDone = true
      return
    }
    if (startupPrismTrimInFlight) return startupPrismTrimInFlight
    startupPrismTrimInFlight = (async () => {
      try {
        const res = await iw.archiveAndTrimSessions('prism', '', {
          keepArchived: 3,
          reason: 'prism-startup-trim',
          activeSessionIds: Array.from(activeAgentSessionIds),
        })
        if (res && res.listSucceeded !== false) {
          startupPrismTrimDone = true
        }
      } catch {
        /* retry on next getState */
      } finally {
        startupPrismTrimInFlight = null
      }
    })()
    return startupPrismTrimInFlight
  }

  async function getAppliedLensesByPathKey(configuredPathKeys = null) {
    if (typeof store.listAppliedLensesByPathKey === 'function') {
      return store.listAppliedLensesByPathKey()
    }
    const keys = Array.isArray(configuredPathKeys) ? configuredPathKeys : await store.listConfiguredPathKeys()
    const out = {}
    for (const k of keys) {
      if (k) out[k] = ['briefing']
    }
    return out
  }

  async function getState(body = {}) {
    if (!isActive()) return disabledReply()
    maybeRunStartupSessionTrim().catch(() => {})
    if (Array.isArray(body.visiblePaths)) {
      await syncVisibleWatchers(body.visiblePaths)
    }
    const targetPath = String(body.path || '').trim()
    const presets = await store.listPresets()
    const configuredPathKeys = await store.listConfiguredPathKeys()
    const appliedLensesByPathKey = await getAppliedLensesByPathKey(configuredPathKeys)
    const autoEnterPathKeys = await getAutoEnterKeys()
    const autoEnterDisabledPathKeys = await getAutoEnterDisabledKeys()
    const globalSettings =
      typeof store.getGlobalSettings === 'function'
        ? await store.getGlobalSettings().catch(() => ({ modelSpec: '', refreshOnOpen: false, autoEnterPrism: false }))
        : { modelSpec: '', refreshOnOpen: false, autoEnterPrism: false }
    let history = typeof store.listPrismHistory === 'function' ? await store.listPrismHistory(10).catch(() => []) : []
    if (!targetPath) {
      return {
        ok: true,
        presets,
        configuredPathKeys,
        appliedLensesByPathKey,
        autoEnterPathKeys,
        autoEnterDisabledPathKeys,
        globalSettings,
        history,
      }
    }
    const pathKey = normalizePrismPathKey(targetPath)
    const config = await store.getFolderConfig(targetPath)
    const briefingLens = hostLenses.get('briefing')
    const gazetteLens = hostLenses.get('gazette')

    const isInitializedBeforeScan = Boolean(
      config || (Array.isArray(appliedLensesByPathKey[pathKey]) && appliedLensesByPathKey[pathKey].length > 0),
    )
    const defaultMaxCommits = isInitializedBeforeScan
      ? DEFAULT_SCAN_LIMITS.maxGitTimelineCommitsInitialized
      : DEFAULT_SCAN_LIMITS.maxGitTimelineCommits
    const requestedMaxCommits =
      Number.isFinite(Number(body.maxCommits)) && Number(body.maxCommits) > 0
        ? Math.min(DEFAULT_SCAN_LIMITS.maxGitTimelineCommitsHard, Math.floor(Number(body.maxCommits)))
        : defaultMaxCommits

    const scanResult = await scanDirectoryForPrism(
      targetPath,
      Object.assign(
        {
          includeGit: config ? config.includeGit : true,
          recentSampleCount: config ? config.recentSampleCount : DEFAULT_SCAN_LIMITS.recentSampleCount,
          execGit: deps.execGit,
          maxCommits: requestedMaxCommits,
        },
        buildGitCacheHooks(pathKey),
      ),
    )

    const briefingSlice = briefingLens
      ? await briefingLens.getStateSlice({ targetPath, config, scanResult, dirtyKeys, pathKey })
      : { cachedBriefing: null, hasInitializedBriefing: false, hasChanges: false }
    const gazetteSlice =
      gazetteLens && typeof gazetteLens.getStateSlice === 'function'
        ? await gazetteLens.getStateSlice({ targetPath, config, scanResult, dirtyKeys, pathKey })
        : null
    const activeGazetteRun = activeRuns.get(`${pathKey}::gazette`) || null
    if (gazetteSlice && activeGazetteRun) {
      gazetteSlice.activeRun = cloneProgressSnapshot(activeGazetteRun)
    }

    if (!scanResult.ok) {
      return {
        ok: false,
        blockedReason: scanResult.blockedReason,
        error: scanResult.error,
        config,
        cachedBriefing: briefingSlice.cachedBriefing || null,
        ...(gazetteSlice ? { gazette: gazetteSlice } : {}),
        presets,
        configuredPathKeys,
        appliedLensesByPathKey,
        autoEnterPathKeys,
        autoEnterDisabledPathKeys,
        globalSettings,
        history,
      }
    }

    const isInitializedDir = Boolean(
      config || briefingSlice.hasInitializedBriefing || (gazetteSlice && gazetteSlice.hasInitializedGazette),
    )
    const shouldRecordHistory =
      body.recordHistory === true || (body.recordHistory === 'if-configured' && isInitializedDir)
    if (shouldRecordHistory && typeof store.recordPrismHistory === 'function') {
      history = await store.recordPrismHistory(scanResult.rootPath).catch(() => history)
    }

    return {
      ok: true,
      pathKey,
      rootPath: scanResult.rootPath,
      overflow: scanResult.overflow,
      stats: scanResult.stats,
      spectrum: scanResult.spectrum,
      timelineBuckets: scanResult.timelineBuckets,
      git: scanResult.git,
      fingerprint: scanResult.fingerprint,
      hasChanges: Boolean(briefingSlice.hasChanges),
      baseCached: Boolean(briefingSlice.baseCached),
      presetCached: Boolean(briefingSlice.presetCached),
      presetMismatch: Boolean(briefingSlice.presetMismatch),
      config,
      cachedBriefing: briefingSlice.cachedBriefing || null,
      ...(gazetteSlice ? { gazette: gazetteSlice } : {}),
      presets,
      configuredPathKeys,
      appliedLensesByPathKey,
      autoEnterPathKeys,
      autoEnterDisabledPathKeys,
      globalSettings,
      history,
    }
  }

  async function preflight(body = {}) {
    if (!isActive()) return disabledReply()
    const targetPath = String(body.path || '').trim()
    const storedConfig = await store.getFolderConfig(targetPath)
    const presets = await store.listPresets()
    const mergedConfig = {
      excludedPaths: Array.isArray(body.excludedPaths)
        ? body.excludedPaths
        : storedConfig
          ? storedConfig.excludedPaths
          : [],
      anchorPaths: Array.isArray(body.anchorPaths) ? body.anchorPaths : storedConfig ? storedConfig.anchorPaths : [],
      explicitAnchors: Boolean(
        body.explicitAnchors ||
        (Array.isArray(body.anchorPaths) && body.anchorPaths.length > 0) ||
        (storedConfig && storedConfig.anchorPaths.length > 0),
      ),
      extraIncludePaths: Array.isArray(body.extraIncludePaths) ? body.extraIncludePaths : [],
      includeGit:
        typeof body.includeGit === 'boolean' ? body.includeGit : storedConfig ? storedConfig.includeGit : true,
      recentSampleCount:
        body.recentSampleCount !== undefined
          ? body.recentSampleCount
          : storedConfig
            ? storedConfig.recentSampleCount
            : DEFAULT_SCAN_LIMITS.recentSampleCount,
    }
    const preflightPathKey = normalizePrismPathKey(targetPath)
    const preflightApplied = await getAppliedLensesByPathKey()
    const isPreflightInitialized = Boolean(
      storedConfig ||
      (preflightPathKey &&
        Array.isArray(preflightApplied[preflightPathKey]) &&
        preflightApplied[preflightPathKey].length > 0),
    )
    const preflightMaxCommits = isPreflightInitialized
      ? DEFAULT_SCAN_LIMITS.maxGitTimelineCommitsInitialized
      : DEFAULT_SCAN_LIMITS.maxGitTimelineCommits
    const scanResult = await scanDirectoryForPrism(
      targetPath,
      Object.assign(
        {
          includeGit: mergedConfig.includeGit,
          recentSampleCount: mergedConfig.recentSampleCount,
          execGit: deps.execGit,
          maxDepth: body.maxDepth,
          maxEntries: body.maxEntries,
          maxCommits: preflightMaxCommits,
        },
        buildGitCacheHooks(preflightPathKey),
      ),
    )
    if (!scanResult.ok) return scanResult

    const selection = resolveEffectiveSelection(scanResult, mergedConfig)
    const budget = estimateTokenBudget(selection, mergedConfig.includeGit ? scanResult.git : null, {
      limit: body.budgetLimit,
    })

    return {
      ok: true,
      pathKey: normalizePrismPathKey(scanResult.rootPath),
      rootPath: scanResult.rootPath,
      overflow: scanResult.overflow,
      tree: scanResult.tree,
      stats: scanResult.stats,
      git: scanResult.git,
      anchorRelPaths: scanResult.anchorRelPaths,
      recentRelPaths: scanResult.recentRelPaths,
      selectedRelPaths: selection.readFiles.map((f) => f.relPath),
      truncatedNotes: selection.truncatedNotes,
      hasRichDocs: selection.hasRichDocs,
      hasImages: selection.hasImages,
      budget,
      config: storedConfig,
      presets,
    }
  }

  async function runTier1Stream({
    spec,
    systemPrompt,
    userPrompt,
    maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
    purpose = 'prism-briefing',
    stepTimeoutMs = null,
    flightKey = '',
    silentProgress = false,
    runTrace,
    liveProgress = null,
  }) {
    const streamTrace = {
      provider: (spec && spec.provider) || '',
      model: (spec && spec.model) || '',
      reasoningEffort: (spec && spec.reasoningEffort) || '',
      chunkCount: 0,
      fallbackUsed: false,
      usageSource: 'none',
      outputChars: 0,
      outputPreview: '',
    }
    if (runTrace) runTrace.streamTrace = streamTrace
    if (isFlightCancelled(flightKey)) {
      pushStep(runTrace, 'llm.stream', 'error', 'cancelled')
      return {
        ok: false,
        errorCode: 'cancelled',
        error: '用户已停止采编任务',
        text: '',
        usage: null,
        streamTrace,
      }
    }
    if (liveProgress && !silentProgress) {
      liveProgress.stage = 'model'
      if (
        !liveProgress.stageLabel ||
        liveProgress.stageLabel.includes('提取') ||
        liveProgress.stageLabel.includes('扫描')
      ) {
        liveProgress.stageLabel = `正在通过 ${spec && spec.model ? spec.model : 'llm.stream'} 生成内容…`
      }
      liveProgress.percent = Math.max(liveProgress.percent || 0, 45)
    }

    const llm = resolveDep(deps.llm)
    if (!llm || typeof llm.stream !== 'function') {
      pushStep(runTrace, 'llm.stream', 'error', 'llm-unavailable')
      return {
        ok: false,
        errorCode: 'llm-unavailable',
        error: '当前未启用可用的模型流通道',
        text: '',
        usage: null,
        streamTrace,
      }
    }
    if (!spec || !spec.model) {
      pushStep(runTrace, 'llm.stream', 'error', 'model-unavailable')
      return {
        ok: false,
        errorCode: 'model-unavailable',
        error: '未找到可用的摘要模型配置',
        text: '',
        usage: null,
        streamTrace,
      }
    }
    const effectiveTimeoutMs = stepTimeoutMs
      ? clampPositiveInt(stepTimeoutMs, STREAM_TIMEOUT_MS, 50, 600000)
      : STREAM_TIMEOUT_MS
    const ac = new AbortController()
    const timeoutHandle = setTimeout(() => {
      try {
        ac.abort()
      } catch {
        /* ignore */
      }
    }, effectiveTimeoutMs)
    if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref()
    registerFlightAbortController(flightKey, ac)
    const signal = ac.signal
    const request = {
      provider: spec.provider || undefined,
      model: spec.model,
      maxTokens: clampPositiveInt(maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS, 512, 16384),
      purpose,
      messages: [
        { role: 'system', content: [{ type: 'text', text: systemPrompt }] },
        { role: 'user', content: [{ type: 'text', text: userPrompt }] },
      ],
    }
    if (spec.reasoningEffort) request.reasoningEffort = spec.reasoningEffort

    let output = ''
    let fallbackText = ''
    let errorCode = null
    let rawUsage = null
    try {
      const iterable = await llm.stream(request, signal)
      if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') {
        pushStep(runTrace, 'llm.stream', 'error', 'llm-invalid-stream')
        return {
          ok: false,
          errorCode: 'llm-invalid-stream',
          error: '模型流响应无效',
          text: '',
          usage: null,
          streamTrace,
        }
      }
      for await (const chunk of iterable) {
        if (isFlightCancelled(flightKey)) {
          errorCode = 'cancelled'
          break
        }
        if (signal.aborted) {
          errorCode = 'timeout'
          break
        }
        streamTrace.chunkCount += 1
        const fail = isErrorFinish(chunk)
        if (fail) {
          errorCode = fail
          break
        }
        const chunkUsage = extractChunkUsage(chunk)
        if (chunkUsage) {
          rawUsage = chunkUsage
          streamTrace.usageSource = 'stream-chunk'
        }
        const delta = deltaTextFromEvent(chunk)
        if (delta) {
          output += delta
          if (liveProgress && !silentProgress) {
            liveProgress.outputChars = output.length
            liveProgress.chunks = streamTrace.chunkCount
            liveProgress.activeFile = null
            liveProgress.activeAction = `模型正在生成语义简报（已接收 ${output.length} 字符）`
            liveProgress.activeTool = 'llm.stream'
            liveProgress.percent = Math.max(
              liveProgress.percent || 45,
              computePrismProgressPercent({
                totalFiles: liveProgress.totalFiles,
                tier1Done: liveProgress.tier1Done,
                readonlyReadDone: liveProgress.readonlyReadDone,
                outputChars: output.length,
                channel: 'llm.stream',
                stage: 'model',
              }),
            )
          }
        } else if (!output) {
          const fb = fallbackTextFromStreamChunk(chunk)
          if (fb) fallbackText = fb
        }
      }
    } catch (error) {
      if (isFlightCancelled(flightKey)) {
        errorCode = 'cancelled'
      } else {
        errorCode = signal.aborted ? 'timeout' : String((error && error.code) || 'llm-throw')
      }
      pushStep(runTrace, 'llm.stream', 'error', `${errorCode}: ${String((error && error.message) || error)}`)
      return {
        ok: false,
        errorCode,
        error:
          errorCode === 'cancelled'
            ? '用户已停止采编任务'
            : String((error && error.message) || error || '模型请求失败'),
        text: '',
        usage: extractRealUsage(rawUsage),
        streamTrace,
      }
    } finally {
      clearTimeout(timeoutHandle)
      unregisterFlightAbortController(flightKey, ac)
    }

    const usage = extractRealUsage(rawUsage)
    if (errorCode) {
      pushStep(runTrace, 'llm.stream', 'error', errorCode)
      return {
        ok: false,
        errorCode,
        error: errorCode === 'cancelled' ? '用户已停止采编任务' : `模型调用失败 (${errorCode})`,
        text: '',
        usage,
        streamTrace,
      }
    }
    if (!output.trim() && fallbackText.trim()) {
      output = fallbackText
      streamTrace.fallbackUsed = true
    }
    const cleaned = output.trim()
    streamTrace.outputChars = cleaned.length
    streamTrace.outputPreview = cleaned.slice(0, 400)
    if (!cleaned) {
      pushStep(runTrace, 'llm.stream', 'error', `empty-output (chunks=${streamTrace.chunkCount})`)
      return {
        ok: false,
        errorCode: 'empty-output',
        error: '模型返回为空（可在「设置与账本 → 诊断与调试」查看流分片计数）',
        text: '',
        usage,
        streamTrace,
      }
    }
    pushStep(runTrace, 'llm.stream', 'ok', `chunks=${streamTrace.chunkCount}, chars=${cleaned.length}`)
    return { ok: true, errorCode: null, text: cleaned, usage, streamTrace }
  }

  async function runReadonlyAgentSession({
    spec,
    systemPrompt,
    userPrompt = '',
    buildUserPrompt = null,
    readonlyTargets = [],
    investigateRootPath = '',
    stepTimeoutMs = null,
    flightKey = '',
    silentProgress = false,
    jsonScorer = null,
    runTrace,
    liveProgress = null,
  }) {
    const sessionTrace = {
      sessionId: '',
      internalWorkspaceId: null,
      investigateRootPath: String(investigateRootPath || ''),
      runDir: '',
      stagedFiles: [],
      stagedNotes: [],
      selectModelError: '',
      permissionPreset: 'not-attempted',
      pollCount: 0,
      sawRunning: false,
      stateErrors: [],
      pendingInput: null,
      eventsError: '',
      recordCount: 0,
      eventTypeCounts: {},
      assistantMessageCount: 0,
      toolCalls: [],
      lastErrorEvent: null,
      usageSource: 'none',
      outputChars: 0,
      outputPreview: '',
    }
    if (runTrace) runTrace.sessionTrace = sessionTrace

    if (isFlightCancelled(flightKey)) {
      pushStep(runTrace, 'agent-session-init', 'error', 'cancelled')
      return {
        ok: false,
        errorCode: 'cancelled',
        error: '用户已停止采编任务',
        text: '',
        usage: extractRealUsage(null),
        sessionTrace,
      }
    }

    const controller = resolveDep(deps.sessionController)
    if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      pushStep(runTrace, 'agent-session-init', 'error', 'sessionController missing')
      return {
        ok: false,
        errorCode: 'session-controller-unavailable',
        error: '只读文档通道不可用（缺少 sessionController）',
        text: '',
        usage: extractRealUsage(null),
        sessionTrace,
      }
    }

    const runId = `prism-${crypto.randomUUID().slice(0, 8)}`
    const runDir = internalPrismRunDir(dataDir, runId)
    sessionTrace.runDir = runDir
    await fsp.mkdir(runDir, { recursive: true })

    const { stagedTargets, stagedNotes } = await stageReadonlyTargets(readonlyTargets, runDir)
    sessionTrace.stagedFiles = stagedTargets.map((f) => ({
      relPath: f.relPath,
      staged: Boolean(f.staged),
      ...(f.stageError ? { error: f.stageError } : {}),
    }))
    sessionTrace.stagedNotes = stagedNotes
    const targetByLookup = new Map()
    for (const st of stagedTargets) {
      if (!st || !st.relPath) continue
      const norm = (val) =>
        String(val || '')
          .trim()
          .replace(/\\/g, '/')
          .toLowerCase()
      if (st.stagedPath) {
        targetByLookup.set(norm(st.stagedPath), st)
        targetByLookup.set(norm(path.basename(st.stagedPath)), st)
      }
      if (st.absPath) targetByLookup.set(norm(st.absPath), st)
      targetByLookup.set(norm(st.relPath), st)
      targetByLookup.set(norm(path.basename(st.relPath)), st)
    }
    const resolveTargetFromToolPath = (rawTarget) => {
      const cleaned = String(rawTarget || '')
        .trim()
        .replace(/\\/g, '/')
        .toLowerCase()
      if (!cleaned) return null
      return targetByLookup.get(cleaned) || targetByLookup.get(path.posix.basename(cleaned)) || null
    }
    if (liveProgress && !silentProgress && Array.isArray(liveProgress.files)) {
      const stagedByRel = new Map(stagedTargets.map((f) => [f.relPath, f]))
      for (const pf of liveProgress.files) {
        const hit = stagedByRel.get(pf.relPath)
        if (hit) pf.status = hit.stageError ? 'error' : 'staged'
      }
      liveProgress.stagedDone = stagedTargets.filter((f) => !f.stageError).length
      liveProgress.stage = 'stage'
      liveProgress.stageLabel = '正在创建只读分析会话…'
      liveProgress.activeFile = stagedTargets[0]
        ? {
            relPath: stagedTargets[0].relPath,
            absPath: stagedTargets[0].absPath || '',
            name: stagedTargets[0].name || path.basename(stagedTargets[0].relPath || ''),
            tier: stagedTargets[0].tier,
            action: '已入站',
          }
        : null
      liveProgress.activeAction = stagedTargets[0]
        ? `已入站只读沙箱：${stagedTargets[0].relPath}`
        : '正在创建只读分析会话…'
      liveProgress.activeTool = 'staging'
      liveProgress.percent = Math.max(liveProgress.percent || 0, computePrismProgressPercent(liveProgress))
    }
    pushStep(
      runTrace,
      'stage-readonly-files',
      stagedNotes.length > 0 ? 'warn' : 'ok',
      `staged ${stagedTargets.filter((f) => f.staged).length}/${stagedTargets.length}`,
    )

    const finalUserPrompt =
      typeof buildUserPrompt === 'function' ? buildUserPrompt(stagedTargets) : String(userPrompt || '')

    let internalWorkspaceId = null
    const iw = deps.internalWorkspaces
    if (iw && typeof iw.ensureWorkspace === 'function') {
      const ws = await iw.ensureWorkspace('prism').catch(() => null)
      if (ws && ws.workspaceId) internalWorkspaceId = ws.workspaceId
    }
    sessionTrace.internalWorkspaceId = internalWorkspaceId

    let sessionId = ''
    let rawUsage = null
    let outputText = ''
    let errorCode = null
    let errorMessage = ''

    try {
      // Pitfall #27: strictly pass workspaceId OR cwd, never both.
      const createReq = internalWorkspaceId ? { workspaceId: internalWorkspaceId } : { cwd: runDir }
      const created = await controller.create(createReq, makeTimeoutSignal(15000))
      sessionId = created && created.sessionId ? String(created.sessionId) : ''
      sessionTrace.sessionId = sessionId
      if (!sessionId) {
        pushStep(runTrace, 'session-create', 'error', 'empty sessionId')
        return {
          ok: false,
          errorCode: 'session-create-failed',
          error: '创建一次性棱镜分析会话失败',
          text: '',
          usage: extractRealUsage(null),
          sessionTrace,
        }
      }
      activeAgentSessionIds.add(sessionId)
      registerFlightSession(flightKey, sessionId)
      pushStep(runTrace, 'session-create', 'ok', sessionId)
      if (liveProgress && !silentProgress) {
        liveProgress.percent = Math.max(liveProgress.percent || 0, 42)
        liveProgress.stageLabel = '只读会话已就绪，正在配置模型…'
      }
      if (iw && typeof iw.attachSessionTo === 'function') {
        await iw.attachSessionTo('prism', sessionId).catch(() => {})
      }

      if (spec && spec.provider && spec.model) {
        try {
          const selRes = await selectSessionLocalModel({
            sessionId,
            provider: spec.provider,
            model: spec.model,
            reasoningEffort: spec.reasoningEffort || '',
            agents: () => resolveDep(deps.agents),
            sessionController: controller,
            llm: () => resolveDep(deps.llm),
            signal: makeTimeoutSignal(10000),
          })
          if (selRes && selRes.ok) {
            pushStep(runTrace, 'select-model', 'ok', `${spec.provider}::${spec.model}`)
            if (liveProgress && !silentProgress) liveProgress.percent = Math.max(liveProgress.percent || 0, 46)
          }
        } catch (err) {
          sessionTrace.selectModelError = String((err && err.message) || err).slice(0, 180)
          pushStep(runTrace, 'select-model', 'warn', sessionTrace.selectModelError)
        }
      }

      await applyReadonlyPermissionPreset({
        sessionId,
        controller,
        permissionPresets: resolveDep(deps.permissionPresets),
        sessions: resolveDep(deps.sessions),
        trace: sessionTrace,
      })

      if (isFlightCancelled(flightKey)) {
        errorCode = 'cancelled'
        errorMessage = '用户已停止采编任务'
        pushStep(runTrace, 'session-prompt', 'error', 'cancelled')
      } else {
        const fullPrompt = `${systemPrompt}\n\n${finalUserPrompt}`
        await controller.prompt(
          {
            sessionId,
            requestId: `prism-req-${runId}`,
            mode: 'queue',
            content: [{ type: 'text', text: fullPrompt }],
          },
          makeTimeoutSignal(20000),
        )
        pushStep(runTrace, 'session-prompt', 'ok', `chars=${fullPrompt.length}`)
        if (liveProgress && !silentProgress) {
          liveProgress.stage = 'model'
          liveProgress.stageLabel = '模型正在读取受限文档/图片并提炼简报…'
          liveProgress.percent = Math.max(liveProgress.percent || 0, 50)
        }

        const readEventsPage = async (maxMessages = 80) => {
          if (typeof controller.events !== 'function') return null
          try {
            return await controller.events(
              { address: { kind: 'session', sessionId }, maxMessages },
              makeTimeoutSignal(15000),
            )
          } catch (err) {
            sessionTrace.eventsError = String((err && err.message) || err).slice(0, 180)
            return null
          }
        }

        const requestedTimeoutMs = stepTimeoutMs
          ? clampPositiveInt(stepTimeoutMs, agentTimeoutMs, 50, 600000)
          : agentTimeoutMs
        const effectiveTimeoutMs = capStepTimeoutMs ? Math.min(agentTimeoutMs, requestedTimeoutMs) : requestedTimeoutMs
        const deadline = now() + effectiveTimeoutMs
        let settled = false
        let sawRunning = false
        let idleTicks = 0
        let consecutiveStateErrors = 0
        let probedPage = null

        while (now() < deadline) {
          if (isFlightCancelled(flightKey)) {
            await cancelSessionSafe(controller, sessionId, 5000)
            errorCode = 'cancelled'
            errorMessage = '用户已停止采编任务'
            pushStep(runTrace, 'session-poll', 'error', 'cancelled')
            break
          }
          let st = null
          let stateFailed = false
          if (typeof controller.state === 'function') {
            sessionTrace.pollCount += 1
            try {
              st = await controller.state({ sessionId }, makeTimeoutSignal(8000))
              consecutiveStateErrors = 0
            } catch (err) {
              stateFailed = true
              consecutiveStateErrors += 1
              if (sessionTrace.stateErrors.length < 10) {
                sessionTrace.stateErrors.push(String((err && err.message) || err).slice(0, 140))
              }
            }
          } else {
            settled = true
            break
          }

          if (stateFailed) {
            if (consecutiveStateErrors >= 6) {
              errorCode = 'state-poll-failed'
              errorMessage = `轮询会话状态连续失败: ${sessionTrace.stateErrors[sessionTrace.stateErrors.length - 1] || 'unknown'}`
              break
            }
            await sleep(agentPollMs)
            continue
          }

          const pendingInput = normalizePendingInput(st && st.pendingInput)
          if (pendingInput) {
            sessionTrace.pendingInput = pendingInput
            await cancelSessionSafe(controller, sessionId, 5000)
            errorCode = 'pending-approval'
            errorMessage = '只读会话触发了工具审批或交互请求，已自动中止（详见诊断）'
            pushStep(runTrace, 'session-poll', 'error', `pendingInput=${JSON.stringify(pendingInput).slice(0, 120)}`)
            break
          }

          const running = Boolean(
            st && (st.running === true || st.busy === true || st.status === 'running' || st.status === 'busy'),
          )
          if (running) {
            sawRunning = true
            sessionTrace.sawRunning = true
            idleTicks = 0
            if (liveProgress && !silentProgress) {
              liveProgress.stage = 'model'
              if (sessionTrace.pollCount === 1 || sessionTrace.pollCount % 2 === 0) {
                const peek = await readEventsPage(40)
                const peekRecords =
                  peek && Array.isArray(peek.records)
                    ? peek.records
                    : peek && Array.isArray(peek.events)
                      ? peek.events
                      : []
                const peekInspect = inspectSessionRecords(peekRecords)
                liveProgress.toolCalls = peekInspect.toolCalls.slice(0, 12)
                const progressFileMap = new Map(
                  Array.isArray(liveProgress.files) ? liveProgress.files.map((item) => [item.relPath, item]) : [],
                )
                const readSet = new Set()
                let latestMatchedTarget = null
                let latestTool = null
                for (const tc of peekInspect.toolCalls) {
                  latestTool = tc
                  const target = resolveTargetFromToolPath(tc.targetPath)
                  if (target) {
                    latestMatchedTarget = { target, tc }
                    const pf = progressFileMap.get(target.relPath)
                    if (tc.finished) {
                      readSet.add(target.relPath)
                      if (pf) pf.status = tc.isError ? 'error' : 'model-read'
                    } else if (pf) {
                      pf.status = 'model-reading'
                    }
                  }
                }
                liveProgress.readonlyReadDone = readSet.size
                liveProgress.completedFiles = Math.min(
                  liveProgress.totalFiles || 0,
                  (liveProgress.tier1Done || 0) + readSet.size,
                )
                if (latestMatchedTarget) {
                  const { target, tc } = latestMatchedTarget
                  const isImg = /image/i.test(tc.name || '') || target.tier === 3
                  liveProgress.activeFile = {
                    relPath: target.relPath,
                    absPath: target.absPath || '',
                    name: target.name || path.basename(target.relPath || ''),
                    tier: target.tier,
                    action: tc.name || 'read',
                  }
                  liveProgress.activeAction = isImg ? `模型正在看：${target.relPath}` : `模型正在读：${target.relPath}`
                  liveProgress.activeTool = tc.name || 'read'
                  liveProgress.stageLabel = isImg ? '模型正在分析图片…' : '模型正在阅读受限文档…'
                } else if (latestTool) {
                  liveProgress.stageLabel = `模型正在分析（${latestTool.name}）…`
                  liveProgress.activeTool = latestTool.name || 'tool'
                }
              }
              liveProgress.percent = Math.max(
                liveProgress.percent || 50,
                computePrismProgressPercent({
                  totalFiles: liveProgress.totalFiles,
                  tier1Done: liveProgress.tier1Done,
                  readonlyReadDone: liveProgress.readonlyReadDone,
                  pollCount: sessionTrace.pollCount,
                  channel: 'agent-readonly',
                  stage: 'model',
                }),
              )
            }
          } else {
            idleTicks += 1
            if (sawRunning) {
              settled = true
              break
            }
            if (idleTicks >= 2) {
              const candidate = await readEventsPage(40)
              const candidateReply = extractFinalAssistantReply(candidate, jsonScorer)
              const candidateRecords =
                candidate && Array.isArray(candidate.records)
                  ? candidate.records
                  : candidate && Array.isArray(candidate.events)
                    ? candidate.events
                    : []
              const candidateInspect = inspectSessionRecords(candidateRecords)
              if (candidateReply.text || candidateInspect.lastErrorEvent) {
                probedPage = candidate
                settled = true
                break
              }
            }
            if (idleTicks >= agentIdleStartMaxTicks) {
              settled = true
              break
            }
          }
          await sleep(agentPollMs)
          if (isFlightCancelled(flightKey)) {
            await cancelSessionSafe(controller, sessionId, 5000)
            errorCode = 'cancelled'
            errorMessage = '用户已停止采编任务'
            pushStep(runTrace, 'session-poll', 'error', 'cancelled')
            break
          }
        }

        if (!errorCode && !settled) {
          await cancelSessionSafe(controller, sessionId, 5000)
          errorCode = 'timeout'
          errorMessage = '只读文档分析会话超时'
          pushStep(runTrace, 'session-poll', 'error', `timeout after ${sessionTrace.pollCount} polls`)
        } else if (!errorCode) {
          pushStep(runTrace, 'session-poll', 'ok', `polls=${sessionTrace.pollCount}, sawRunning=${sawRunning}`)
          let evRes = await readEventsPage(80)
          if (!evRes && probedPage) evRes = probedPage
          let records =
            evRes && Array.isArray(evRes.records)
              ? evRes.records
              : evRes && Array.isArray(evRes.events)
                ? evRes.events
                : []
          let latest = extractFinalAssistantReply(evRes, jsonScorer)

          const persistence = resolveDep(deps.sessionPersistence)
          if (!latest.text && (sawRunning || records.length === 0)) {
            if (persistence && typeof persistence.flush === 'function') {
              await persistence.flush().catch(() => {})
            }
            for (let retry = 0; retry < 2 && !latest.text; retry += 1) {
              await sleep(agentPollMs)
              const retryRes = await readEventsPage(80)
              if (retryRes) {
                evRes = retryRes
                records = Array.isArray(retryRes.records)
                  ? retryRes.records
                  : Array.isArray(retryRes.events)
                    ? retryRes.events
                    : []
                latest = extractFinalAssistantReply(retryRes, jsonScorer)
                if (inspectSessionRecords(records).lastErrorEvent) break
              }
            }
          }

          const inspected = inspectSessionRecords(records)
          sessionTrace.recordCount = inspected.recordCount
          sessionTrace.eventTypeCounts = inspected.eventTypeCounts
          sessionTrace.assistantMessageCount = inspected.assistantMessageCount
          sessionTrace.toolCalls = inspected.toolCalls
          sessionTrace.lastErrorEvent = inspected.lastErrorEvent

          outputText = latest.text || ''
          sessionTrace.outputChars = outputText.length
          sessionTrace.outputPreview = outputText.slice(0, 400)

          // Review Focus #2: flush persistence & read real tokenUsage BEFORE destroying session.
          if (persistence && typeof persistence.flush === 'function') {
            await persistence.flush().catch(() => {})
          }
          if (typeof controller.projections === 'function') {
            const proj = await controller.projections({ sessionId }, makeTimeoutSignal(8000)).catch(() => null)
            const tu = proj && proj.values ? proj.values.tokenUsage : null
            if (tu) {
              rawUsage = tu
              sessionTrace.usageSource = 'projections'
            }
          }
          if (!rawUsage) {
            const projCache = resolveDep(deps.sessionProjectionCache)
            if (projCache && typeof projCache.get === 'function') {
              const cachedProj = await Promise.resolve(projCache.get(sessionId)).catch(() => null)
              const tu =
                cachedProj && cachedProj.values ? cachedProj.values.tokenUsage : cachedProj && cachedProj.tokenUsage
              if (tu) {
                rawUsage = tu
                sessionTrace.usageSource = 'projectionCache'
              }
            }
          }
          if (!rawUsage) {
            const fallbackUsage = sumAssistantEventUsage(records)
            if (fallbackUsage) {
              rawUsage = fallbackUsage
              sessionTrace.usageSource = 'assistantEventUsage'
            }
          }

          if (!outputText) {
            if (inspected.lastErrorEvent) {
              errorCode = inspected.lastErrorEvent.code || 'agent-turn-error'
              errorMessage = inspected.lastErrorEvent.message || '只读会话执行异常'
            } else {
              errorCode = 'empty-output'
              errorMessage = '只读会话未输出简报内容（可在「设置与账本 → 诊断与调试」查看会话事件与调用追踪）'
            }
            pushStep(
              runTrace,
              'session-events',
              'error',
              `${errorCode}: records=${sessionTrace.recordCount}, assistant=${sessionTrace.assistantMessageCount}`,
            )
          } else {
            pushStep(
              runTrace,
              'session-events',
              'ok',
              `records=${sessionTrace.recordCount}, chars=${outputText.length}`,
            )
          }
        }
      }
    } catch (error) {
      errorCode = isFlightCancelled(flightKey) ? 'cancelled' : String((error && error.code) || 'agent-session-error')
      errorMessage =
        errorCode === 'cancelled'
          ? '用户已停止采编任务'
          : String((error && error.message) || error || '只读会话执行失败')
      pushStep(runTrace, 'agent-session-exception', 'error', errorMessage)
    } finally {
      if (sessionId) {
        activeAgentSessionIds.delete(sessionId)
        unregisterFlightSession(flightKey, sessionId)
        if (iw && typeof iw.archiveAndTrimSessions === 'function') {
          await iw
            .archiveAndTrimSessions('prism', sessionId, {
              keepArchived: 3,
              reason: 'prism-oneshot',
              runDirs: [runDir],
              activeSessionIds: Array.from(activeAgentSessionIds),
            })
            .catch(() => {})
        } else if (iw && typeof iw.disposeDisposableSession === 'function') {
          await iw.disposeDisposableSession(sessionId, { reason: 'prism-oneshot', runDirs: [runDir] }).catch(() => {})
        } else {
          const persistence = resolveDep(deps.sessionPersistence)
          if (persistence && typeof persistence.delete === 'function') {
            await persistence.delete(sessionId).catch(() => {})
          }
          await fsp.rm(runDir, { recursive: true, force: true }).catch(() => {})
        }
      } else {
        await fsp.rm(runDir, { recursive: true, force: true }).catch(() => {})
      }
    }

    const usage = extractRealUsage(rawUsage)
    if (errorCode) {
      return { ok: false, errorCode, error: errorMessage || errorCode, text: '', usage, sessionTrace }
    }
    return { ok: true, errorCode: null, text: outputText, usage, sessionTrace }
  }

  function buildDiagnosticSummary(runTrace) {
    if (!runTrace) return null
    const st = runTrace.sessionTrace || null
    const lt = runTrace.streamTrace || null
    const spec = runTrace.modelSpec || {}
    return {
      runId: runTrace.runId,
      channel: runTrace.channel || '',
      provider: spec.provider || '',
      model: spec.model || '',
      durationMs: runTrace.durationMs || 0,
      status: runTrace.status || 'unknown',
      errorCode: runTrace.errorCode || null,
      baseCacheHit: Boolean(runTrace.baseCacheHit),
      pollCount: st ? st.pollCount : null,
      sawRunning: st ? Boolean(st.sawRunning) : null,
      recordCount: st ? st.recordCount : null,
      chunkCount: lt ? lt.chunkCount : null,
      warnings: runTrace.specGuard && Array.isArray(runTrace.specGuard.warnings) ? runTrace.specGuard.warnings : [],
    }
  }

  async function collectDiagnosticsEnv() {
    const llm = resolveDep(deps.llm)
    const controller = resolveDep(deps.sessionController)
    const persistence = resolveDep(deps.sessionPersistence)
    const projCache = resolveDep(deps.sessionProjectionCache)
    const modelController = resolveDep(deps.modelController)
    const iw = deps.internalWorkspaces || null
    const permissionPresets = resolveDep(deps.permissionPresets)
    const sessions = resolveDep(deps.sessions)
    const storeInfo =
      typeof store.getDiagnosticsInfo === 'function'
        ? await store.getDiagnosticsInfo().catch((err) => ({ ok: false, error: String((err && err.message) || err) }))
        : { ok: true, note: 'custom-store' }

    const defaultModelSpec = await resolveModelSpec(null).catch(() => ({
      provider: '',
      model: '',
      reasoningEffort: '',
    }))

    const controllerMethods = []
    if (controller && typeof controller === 'object') {
      for (const m of [
        'modelCatalog',
        'catalog',
        'create',
        'selectModel',
        'prompt',
        'state',
        'events',
        'projections',
        'cancel',
        'resolveAgent',
      ]) {
        if (typeof controller[m] === 'function') controllerMethods.push(m)
      }
    }

    let permissionCatalogSummary = []
    if (permissionPresets && typeof permissionPresets.catalog === 'function') {
      try {
        const cat = permissionPresets.catalog()
        for (const opt of (cat && cat.options) || []) {
          if (!opt || !opt.value) continue
          let spec = null
          try {
            spec = typeof permissionPresets.resolve === 'function' ? permissionPresets.resolve(opt.value) : null
          } catch {
            spec = null
          }
          permissionCatalogSummary.push({
            value: opt.value,
            name: opt.name || opt.value,
            sandbox: spec ? spec.sandbox : null,
            approval: spec ? spec.approval : null,
          })
        }
      } catch {
        permissionCatalogSummary = []
      }
    }

    return {
      active: Boolean(isActive()),
      disposed,
      dataDir,
      watcherCount: watchers.size,
      visiblePathsCount: visibleRawPaths.size,
      inFlightCount: inFlightKeys.size,
      dirtyCount: dirtyKeys.size,
      capabilities: {
        llmStream: Boolean(llm && typeof llm.stream === 'function'),
        modelController: Boolean(modelController && typeof modelController.catalog === 'function'),
        sessionController: Boolean(
          controller && typeof controller.create === 'function' && typeof controller.prompt === 'function',
        ),
        sessionControllerMethods: controllerMethods,
        sessionPersistence: Boolean(persistence && typeof persistence.flush === 'function'),
        sessionProjectionCache: Boolean(projCache && typeof projCache.get === 'function'),
        internalWorkspaces: Boolean(iw && typeof iw.ensureWorkspace === 'function'),
        permissionPresets: Boolean(permissionPresets && typeof permissionPresets.catalog === 'function'),
        sessions: Boolean(sessions && typeof sessions.get === 'function'),
      },
      defaultModelSpec,
      modelCatalogError: lastModelCatalogError || '',
      permissionCatalogSummary,
      store: storeInfo,
    }
  }

  async function runDiagnosticsProbe(targetPath = '') {
    const env = await collectDiagnosticsEnv()
    const checks = []
    checks.push({
      id: 'prism-active',
      label: 'Prism 组件门控',
      status: env.active ? 'ok' : 'fail',
      detail: env.active ? '已启用 (info.prism = true)' : '当前未启用',
    })
    checks.push({
      id: 'sqlite-store',
      label: 'SQLite WASM 双库',
      status: env.store && env.store.ok ? 'ok' : 'fail',
      detail:
        env.store && env.store.ok
          ? `配置 ${env.store.folderConfigsCount ?? 0} · 预设 ${env.store.presetsCount ?? 0} · 账本 ${env.store.usageLogsCount ?? 0} · 简报 ${env.store.cachedBriefingsCount ?? 0}（基础 ${env.store.baseCacheCount ?? 0} / 语义 ${env.store.semanticCacheCount ?? 0}）`
          : (env.store && env.store.error) || '数据库初始化失败',
    })
    checks.push({
      id: 'model-spec',
      label: '默认摘要模型解析',
      status: env.defaultModelSpec && env.defaultModelSpec.model ? 'ok' : 'fail',
      detail:
        env.defaultModelSpec && env.defaultModelSpec.model
          ? `${env.defaultModelSpec.provider || '(default)'}::${env.defaultModelSpec.model}${env.defaultModelSpec.reasoningEffort ? ` (${env.defaultModelSpec.reasoningEffort})` : ''}`
          : env.modelCatalogError
            ? `未能从模型目录解析到可用模型 (${env.modelCatalogError})`
            : '未能从模型目录解析到可用模型',
    })
    checks.push({
      id: 'llm-stream',
      label: 'Channel 1 轻量流通道 (llm.stream)',
      status: env.capabilities.llmStream ? 'ok' : 'warn',
      detail: env.capabilities.llmStream
        ? 'ctx.llm.stream 可用'
        : '缺少 ctx.llm.stream（仅 Tier 1 目录将无法直接流式生成）',
    })
    const methods = env.capabilities.sessionControllerMethods || []
    const requiredMethods = ['create', 'prompt', 'state', 'events']
    const missingMethods = requiredMethods.filter((m) => !methods.includes(m))
    checks.push({
      id: 'session-controller',
      label: 'Channel 2 只读会话通道 (sessionController)',
      status: env.capabilities.sessionController && missingMethods.length === 0 ? 'ok' : 'fail',
      detail:
        missingMethods.length === 0 ? `方法就绪: ${methods.join(', ')}` : `缺少必要方法: ${missingMethods.join(', ')}`,
    })

    const iw = deps.internalWorkspaces
    if (iw && typeof iw.ensureWorkspace === 'function') {
      try {
        const ws = await iw.ensureWorkspace('prism')
        checks.push({
          id: 'internal-workspace',
          label: 'Prism 内部工作区沙箱',
          status: ws && ws.workspaceId ? 'ok' : 'warn',
          detail: ws && ws.workspaceId ? `workspaceId=${ws.workspaceId}` : '未返回 workspaceId（将回退 cwd 模式）',
        })
      } catch (err) {
        checks.push({
          id: 'internal-workspace',
          label: 'Prism 内部工作区沙箱',
          status: 'warn',
          detail: `ensureWorkspace 异常: ${String((err && err.message) || err).slice(0, 140)}`,
        })
      }
    } else {
      checks.push({
        id: 'internal-workspace',
        label: 'Prism 内部工作区沙箱',
        status: 'warn',
        detail: '未注入 internalWorkspaces，将使用临时 cwd',
      })
    }

    const readonlyPreset = (env.permissionCatalogSummary || []).find((p) => p.sandbox === 'read-only') || null
    checks.push({
      id: 'permission-presets',
      label: '只读权限预设',
      status: env.capabilities.permissionPresets ? (readonlyPreset ? 'ok' : 'warn') : 'warn',
      detail: readonlyPreset
        ? `检测到只读预设: ${readonlyPreset.value} (approval=${readonlyPreset.approval || '—'})`
        : env.capabilities.permissionPresets
          ? '未在目录中找到 sandbox=read-only 的预设，将沿用默认会话权限'
          : '未注入 permissionPresets / sessions',
    })

    const cleanTarget = String(targetPath || '').trim()
    if (cleanTarget) {
      const scanRes = await scanDirectoryForPrism(cleanTarget, { includeGit: true, execGit: deps.execGit }).catch(
        (err) => ({ ok: false, error: String((err && err.message) || err) }),
      )
      if (!scanRes || !scanRes.ok) {
        checks.push({
          id: 'target-scan',
          label: '当前目录扫描演练',
          status: 'fail',
          detail: (scanRes && scanRes.error) || '扫描失败',
        })
      } else {
        const cfg = await store.getFolderConfig(cleanTarget).catch(() => null)
        const sel = resolveEffectiveSelection(scanRes, cfg || {})
        const roCount = sel.readFiles.filter((f) => f.tier === 2 || f.tier === 3).length
        const gitSummary =
          scanRes.git && scanRes.git.present
            ? `${scanRes.git.branch || 'HEAD'} (${Array.isArray(scanRes.git.commits) ? scanRes.git.commits.length : 0} commits${scanRes.git.error ? `, warn: ${scanRes.git.error}` : ''})`
            : '未检测到'
        checks.push({
          id: 'target-scan',
          label: '当前目录扫描演练',
          status: 'ok',
          detail: `总文件 ${scanRes.stats.totalFiles} · Git: ${gitSummary} · 拟入参 ${sel.readFiles.length}（其中 Tier 2/3 只读文件 ${roCount}，将走 ${roCount > 0 ? 'agent-readonly' : 'llm.stream'}）`,
        })
      }
    }

    return { ok: true, checkedAt: now(), checks, env }
  }

  async function collectSyncMetadata() {
    const nextConfiguredKeys = await store.listConfiguredPathKeys()
    return {
      configuredPathKeys: nextConfiguredKeys,
      appliedLensesByPathKey: await getAppliedLensesByPathKey(nextConfiguredKeys),
      autoEnterPathKeys: await getAutoEnterKeys(),
      autoEnterDisabledPathKeys: await getAutoEnterDisabledKeys(),
    }
  }

  function markFreshAfterGenerate(pathKey, rootPath, lensId = 'briefing') {
    dirtyKeys.delete(pathKey)
    const ts = now()
    pruneMapByTtl(lastGenAtByKey, GEN_COOLDOWN_TTL_MS, (v) => Number(v) || 0, ts)
    touchMapLru(lastGenAtByKey, pathKey, ts, MAX_GEN_COOLDOWN_KEYS)
    touchMapLru(lastGenAtByKey, `${pathKey}::${normalizeLensId(lensId)}`, ts, MAX_GEN_COOLDOWN_KEYS)
    if (visibleRawPaths.has(pathKey)) ensureWatcher(rootPath)
  }

  async function runModelText({
    spec,
    systemPrompt,
    userPrompt = '',
    buildUserPrompt = null,
    readonlyTargets = [],
    forceReadonlyAgent = false,
    investigateRootPath = '',
    stepTimeoutMs = null,
    flightKey = '',
    silentProgress = false,
    jsonScorer = null,
    maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
    purpose = 'prism-briefing',
    runTrace,
    liveProgress = null,
  }) {
    const targets = Array.isArray(readonlyTargets) ? readonlyTargets : []
    if (targets.length > 0 || (forceReadonlyAgent && hasReadonlyAgent())) {
      return runReadonlyAgentSession({
        spec,
        systemPrompt,
        userPrompt,
        buildUserPrompt,
        readonlyTargets: targets,
        investigateRootPath,
        stepTimeoutMs,
        flightKey,
        silentProgress,
        jsonScorer,
        runTrace,
        liveProgress,
      })
    }
    const finalUserPrompt = typeof buildUserPrompt === 'function' ? buildUserPrompt([]) : String(userPrompt || '')
    return runTier1Stream({
      spec,
      systemPrompt,
      userPrompt: finalUserPrompt,
      maxOutputTokens,
      purpose,
      stepTimeoutMs,
      flightKey,
      silentProgress,
      runTrace,
      liveProgress,
    })
  }

  const coreApi = {
    now,
    onLog,
    pushStep,
    buildDiagnosticSummary,
    extractRealUsage,
    computeProgressPercent: computePrismProgressPercent,
    hasReadonlyAgent,
    isCancelled: (fk) => isFlightCancelled(fk),
    resolveModelSpec,
    runModelText,
    collectSyncMetadata,
    markFreshAfterGenerate,
    scanDirectory: (targetPath, opts = {}) => {
      const pKey = normalizePrismPathKey(targetPath)
      const cacheHooks = pKey ? buildGitCacheHooks(pKey) : {}
      return scanDirectoryForPrism(
        targetPath,
        Object.assign(
          {
            execGit: deps.execGit,
            maxCommits: DEFAULT_SCAN_LIMITS.maxGitTimelineCommitsInitialized,
          },
          cacheHooks,
          opts,
        ),
      )
    },
    extractGitDiff: (opts = {}) => extractGitDiff(Object.assign({ execGit: deps.execGit }, opts)),
    extractCommitFileManifest: (opts = {}) => extractCommitFileManifest(Object.assign({ execGit: deps.execGit }, opts)),
    readSourceLineRange: (opts = {}) => readSourceLineRange(Object.assign({ execGit: deps.execGit }, opts)),
    isGeneratedOrLockPath,
  }

  async function generate(body = {}) {
    if (!isActive()) return disabledReply()
    const targetPath = String(body.path || '').trim()
    const pathKey = normalizePrismPathKey(targetPath)
    if (!pathKey) return { ok: false, error: '目录路径为空' }
    const lensId = normalizeLensId(body.lensId, 'briefing')
    const lens = hostLenses.get(lensId)
    if (!lens || typeof lens.generate !== 'function') {
      return { ok: false, errorCode: 'unknown-lens', error: `未注册的透镜模块: ${lensId}` }
    }
    const flightKey = `${pathKey}::${lensId}`
    if (inFlightKeys.has(flightKey)) {
      return {
        ok: false,
        lensId,
        errorCode: 'already-running',
        error: lensId === 'gazette' ? '该目录正在采编专属报道，请稍候' : '该目录正在生成简报，请稍候',
      }
    }

    inFlightKeys.add(flightKey)
    cancelledFlightKeys.delete(flightKey)
    const startedAt = now()
    const runTrace = {
      runId: `diag-${crypto.randomUUID().slice(0, 8)}`,
      lensId,
      mode: String(body.mode || ''),
      startedAt,
      finishedAt: 0,
      durationMs: 0,
      pathKey,
      rawPath: targetPath,
      channel: '',
      status: 'running',
      errorCode: null,
      error: '',
      modelSpec: null,
      scanSummary: null,
      steps: [],
      sessionTrace: null,
      streamTrace: null,
      specGuard: null,
      usage: null,
    }
    const liveProgress = {
      runId: runTrace.runId,
      lensId,
      mode: String(body.mode || ''),
      pathKey,
      rawPath: targetPath,
      status: 'running',
      startedAt,
      percent: 10,
      stage: 'scan',
      stageLabel: lensId === 'gazette' ? '正在扫描目录与去重选材…' : '正在扫描目录结构与 Git 提交…',
      channel: '',
      provider: '',
      model: '',
      baseCacheHit: false,
      gitCommitsCount: 0,
      totalFiles: 0,
      completedFiles: 0,
      tier1Total: 0,
      tier1Done: 0,
      readonlyTotal: 0,
      stagedDone: 0,
      readonlyReadDone: 0,
      activeFile: null,
      activeAction: lensId === 'gazette' ? '正在扫描目录与去重选材…' : '正在扫描目录结构与 Git 提交…',
      activeTool: 'scan',
      outputChars: 0,
      chunks: 0,
      cancellable: true,
      cancelling: false,
      partialRevision: 0,
      partialIssueId: '',
      completedStoryCount: 0,
      totalStoryCount: 0,
      storyStatuses: [],
      completedStoryEvents: [],
      files: [],
      toolCalls: [],
    }
    activeRuns.set(flightKey, liveProgress)
    const runCore = Object.assign({}, coreApi, {
      flightKey,
      isCancelled: () => isFlightCancelled(flightKey),
      runModelText: (opts = {}) => runModelText(Object.assign({ flightKey }, opts)),
    })

    const executeRun = async () => {
      let finalResult = null
      let terminalStatus = 'error'
      try {
        finalResult = await lens.generate({
          body,
          targetPath,
          pathKey,
          startedAt,
          runTrace,
          liveProgress,
          core: runCore,
        })
        if (finalResult && finalResult.errorCode === 'cancelled') {
          terminalStatus = 'cancelled'
        } else if (finalResult && finalResult.ok) {
          terminalStatus = 'done'
        } else {
          terminalStatus = 'error'
        }
        return finalResult
      } catch (err) {
        const errMsg = String((err && err.message) || err || '棱镜生成异常')
        runTrace.status = 'error'
        runTrace.errorCode = 'generate-exception'
        runTrace.error = errMsg
        finalResult = {
          ok: false,
          lensId,
          errorCode: 'generate-exception',
          error: errMsg,
          diagnosticRunId: runTrace.runId,
          diagnosticSummary: buildDiagnosticSummary(runTrace),
        }
        terminalStatus = 'error'
        return finalResult
      } finally {
        if (runTrace.finishedAt === 0) {
          runTrace.finishedAt = now()
          runTrace.durationMs = Math.max(0, runTrace.finishedAt - startedAt)
        }
        liveProgress.status = terminalStatus
        liveProgress.finishedAt = runTrace.finishedAt
        if (terminalStatus === 'done') {
          liveProgress.percent = 100
          liveProgress.stage = 'done'
        }
        recordDiagnosticRun(runTrace)
        // Record completed snapshot BEFORE removing from activeRuns so status polling never sees a gap!
        recordCompletedRun({
          runId: runTrace.runId,
          flightKey,
          pathKey,
          lensId,
          mode: String(body.mode || ''),
          status: terminalStatus,
          result: finalResult,
          progress: liveProgress,
        })
        cancelledFlightKeys.delete(flightKey)
        activeSessionsByFlight.delete(flightKey)
        activeAbortControllersByFlight.delete(flightKey)
        activeRuns.delete(flightKey)
        inFlightKeys.delete(flightKey)
      }
    }

    if (body.async === true) {
      Promise.resolve()
        .then(() => executeRun())
        .catch(() => {})
      return {
        ok: true,
        accepted: true,
        async: true,
        runId: runTrace.runId,
        lensId,
        mode: String(body.mode || ''),
        pathKey,
        rawPath: targetPath,
        progress: cloneProgressSnapshot(liveProgress),
      }
    }
    return executeRun()
  }

  async function updateConfig(body = {}) {
    if (!isActive()) return disabledReply()
    const op = String(body.op || 'listPresets')
    if (op === 'getFolder') {
      const targetPath = String(body.path || '').trim()
      if (!targetPath) return { ok: true, config: null }
      const config = await store.getFolderConfig(targetPath)
      return { ok: true, config }
    }
    if (op === 'saveFolder') {
      const targetPath = String(body.path || '').trim()
      if (!targetPath) return { ok: false, error: '目录路径为空' }
      const config = await store.saveFolderConfig(targetPath, body.config || {})
      const nextConfiguredKeys = await store.listConfiguredPathKeys()
      return {
        ok: true,
        config,
        configuredPathKeys: nextConfiguredKeys,
        appliedLensesByPathKey: await getAppliedLensesByPathKey(nextConfiguredKeys),
        autoEnterPathKeys: await getAutoEnterKeys(),
        autoEnterDisabledPathKeys: await getAutoEnterDisabledKeys(),
      }
    }
    if (op === 'resetFolder') {
      const targetPath = String(body.path || '').trim()
      if (!targetPath) return { ok: false, error: '目录路径为空' }
      const pathKey = normalizePrismPathKey(targetPath)
      clearWatcher(pathKey)
      dirtyKeys.delete(pathKey)
      lastGenAtByKey.delete(pathKey)
      clearGitCommitCacheForPath(pathKey)
      const resetRes =
        typeof store.resetFolderState === 'function'
          ? await store.resetFolderState(targetPath)
          : { ok: false, error: '存储不支持重置目录状态' }
      if (!resetRes || !resetRes.ok) {
        return { ok: false, error: (resetRes && resetRes.error) || '重置目录棱镜状态失败' }
      }
      const nextConfiguredKeys = await store.listConfiguredPathKeys()
      const history = typeof store.listPrismHistory === 'function' ? await store.listPrismHistory(10) : []
      return {
        ok: true,
        pathKey,
        configuredPathKeys: nextConfiguredKeys,
        appliedLensesByPathKey: await getAppliedLensesByPathKey(nextConfiguredKeys),
        autoEnterPathKeys: await getAutoEnterKeys(),
        autoEnterDisabledPathKeys: await getAutoEnterDisabledKeys(),
        history,
      }
    }
    if (op === 'resetLens') {
      const targetPath = String(body.path || '').trim()
      if (!targetPath) return { ok: false, error: '目录路径为空' }
      const lensId = normalizeLensId(body.lensId, 'briefing')
      const pathKey = normalizePrismPathKey(targetPath)
      const resetRes =
        typeof store.resetLensState === 'function'
          ? await store.resetLensState(targetPath, lensId)
          : { ok: false, error: '存储不支持单透镜重置' }
      if (!resetRes || !resetRes.ok) {
        return { ok: false, error: (resetRes && resetRes.error) || '重置当前透镜失败' }
      }
      lastGenAtByKey.delete(`${pathKey}::${lensId}`)
      const syncPayload = await collectSyncMetadata()
      return Object.assign({ ok: true, pathKey, lensId }, syncPayload)
    }
    if (op === 'listUsageLogs') {
      const rows = await store.listTokenUsage({
        path: body.path || '',
        lensId: body.lensId || '',
        limit: body.limit,
        sinceMs: body.sinceMs,
      })
      return { ok: true, rows }
    }
    if (op === 'getGlobalSettings') {
      const globalSettings =
        typeof store.getGlobalSettings === 'function'
          ? await store.getGlobalSettings()
          : { modelSpec: '', refreshOnOpen: false, autoEnterPrism: false }
      return { ok: true, globalSettings }
    }
    if (op === 'saveGlobalSettings') {
      const globalSettings =
        typeof store.saveGlobalSettings === 'function'
          ? await store.saveGlobalSettings(body.settings || {})
          : { modelSpec: '', refreshOnOpen: false, autoEnterPrism: false }
      return {
        ok: true,
        globalSettings,
        autoEnterPathKeys: await getAutoEnterKeys(),
        autoEnterDisabledPathKeys: await getAutoEnterDisabledKeys(),
      }
    }
    if (op === 'listHistory') {
      const history = typeof store.listPrismHistory === 'function' ? await store.listPrismHistory(body.limit || 10) : []
      return { ok: true, history }
    }
    if (op === 'openHistory') {
      const rawTarget = String(body.path || '').trim()
      if (!rawTarget) return { ok: false, missing: true, error: '目录路径为空', history: [] }
      let resolved = rawTarget
      try {
        resolved = path.resolve(rawTarget)
      } catch {
        resolved = rawTarget
      }
      let validDir = false
      try {
        const st = await fsp.stat(resolved)
        validDir = Boolean(st && st.isDirectory())
      } catch {
        validDir = false
      }
      if (!validDir) {
        const history = typeof store.removePrismHistory === 'function' ? await store.removePrismHistory(rawTarget) : []
        return { ok: false, missing: true, error: '目录已不存在', history }
      }
      const history = typeof store.recordPrismHistory === 'function' ? await store.recordPrismHistory(resolved) : []
      return { ok: true, path: resolved, history }
    }
    if (op === 'removeHistory') {
      const history =
        typeof store.removePrismHistory === 'function' ? await store.removePrismHistory(body.path || '') : []
      return { ok: true, history }
    }
    if (op === 'clearHistory') {
      const history = typeof store.clearPrismHistory === 'function' ? await store.clearPrismHistory() : []
      return { ok: true, history }
    }
    if (op === 'diagnostics') {
      const env = await collectDiagnosticsEnv()
      const filterKey = normalizePrismPathKey(body.path || '')
      const limit = clampPositiveInt(body.limit, 20, 1, MAX_DIAG_RUNS)
      const filtered = filterKey
        ? diagRuns.filter(
            (r) =>
              r.pathKey === filterKey ||
              String(r.rawPath || '')
                .toLowerCase()
                .includes(filterKey),
          )
        : diagRuns
      return { ok: true, env, runs: filtered.slice(0, limit) }
    }
    if (op === 'probeDiagnostics') {
      return runDiagnosticsProbe(body.path || '')
    }
    if (op === 'clearDiagnostics') {
      const cleared = diagRuns.length
      diagRuns.length = 0
      return { ok: true, cleared }
    }
    if (op === 'cancelGenerate') {
      const key = normalizePrismPathKey(body.path || '')
      const reqLens = body.lensId ? normalizeLensId(body.lensId, '') : ''
      const matchedFlights = []
      if (key) {
        if (reqLens) {
          const fk = `${key}::${reqLens}`
          if (inFlightKeys.has(fk) || activeRuns.has(fk)) matchedFlights.push(fk)
        } else {
          for (const fk of inFlightKeys) {
            if (fk.startsWith(`${key}::`)) matchedFlights.push(fk)
          }
        }
      }
      const controller = resolveDep(deps.sessionController)
      const cancelPromises = []
      for (const fk of matchedFlights) {
        cancelledFlightKeys.add(fk)
        const live = activeRuns.get(fk)
        if (live) {
          live.cancelling = true
          live.activeAction = '正在停止当前采编任务…'
          live.stageLabel = '正在停止当前采编任务…'
        }
        const aborters = activeAbortControllersByFlight.get(fk)
        if (aborters) {
          for (const ac of aborters) {
            try {
              ac.abort()
            } catch {
              /* ignore */
            }
          }
        }
        const sessionsForFlight = activeSessionsByFlight.get(fk)
        if (sessionsForFlight && controller && typeof controller.cancel === 'function') {
          for (const sid of sessionsForFlight) {
            cancelPromises.push(cancelSessionSafe(controller, sid, 5000))
          }
        }
      }
      if (cancelPromises.length > 0) await Promise.allSettled(cancelPromises)
      return { ok: true, cancelled: matchedFlights.length > 0, cancelledFlights: matchedFlights }
    }
    if (op === 'generateStatus') {
      const key = normalizePrismPathKey(body.path || '')
      const reqLens = body.lensId ? normalizeLensId(body.lensId, '') : ''
      const reqRunId = typeof body.runId === 'string' ? body.runId.trim() : ''
      let live = null
      if (key) {
        if (reqLens) {
          live = activeRuns.get(`${key}::${reqLens}`) || null
        } else {
          live = activeRuns.get(`${key}::briefing`) || activeRuns.get(`${key}::gazette`) || null
          if (!live) {
            for (const [k, val] of activeRuns.entries()) {
              if (k.startsWith(`${key}::`)) {
                live = val
                break
              }
            }
          }
        }
      }
      if (live && (!reqRunId || live.runId === reqRunId)) {
        return {
          ok: true,
          active: true,
          status: 'running',
          runId: live.runId || '',
          progress: cloneProgressSnapshot(live),
        }
      }
      pruneMapByTtl(completedRuns, now(), COMPLETED_RUN_TTL_MS, (entry) => entry && entry.finishedAt)
      let completed = reqRunId ? completedRuns.get(reqRunId) || null : null
      if (!completed && !reqRunId && key && reqLens) {
        const latestId = latestCompletedRunByFlight.get(`${key}::${reqLens}`) || ''
        if (latestId) completed = completedRuns.get(latestId) || null
      }
      if (completed) {
        return {
          ok: true,
          active: false,
          status: completed.status || 'done',
          runId: completed.runId,
          result: completed.result || null,
          progress: completed.progress ? cloneProgressSnapshot(completed.progress) : null,
        }
      }
      return {
        ok: true,
        active: false,
        status: 'idle',
        runId: reqRunId,
        progress: null,
      }
    }
    if (op === 'loadMoreGitCommits') {
      const targetPath = String(body.path || '').trim()
      if (!targetPath) return { ok: false, error: '目录路径为空' }
      const pathKey = normalizePrismPathKey(targetPath)
      const hardCap = DEFAULT_SCAN_LIMITS.maxGitTimelineCommitsHard
      const skip = Math.max(0, Math.min(hardCap, Math.floor(Number(body.skip) || 0)))
      const limit = Math.max(
        1,
        Math.min(50, Math.floor(Number(body.limit) || DEFAULT_SCAN_LIMITS.maxGitTimelineCommitsInitialized)),
      )
      const page = await fetchGitCommitPage(targetPath, {
        skip,
        limit,
        hardCap,
        execGit: deps.execGit,
      })
      if (!page || !page.ok) {
        return {
          ok: false,
          error: (page && page.error) || '加载更早 Git 提交失败',
          commits: [],
          freshCommits: [],
          hasMoreCommits: false,
        }
      }
      const headSha = String(page.headSha || '').trim()
      const key = gitCacheKey(pathKey, headSha)
      const existing = key ? gitCommitCache.get(key) : null
      const canMergeIntoPrefixCache = Boolean(
        key && (skip === 0 || (existing && Array.isArray(existing.commits) && existing.commits.length >= skip)),
      )
      const mergedCommits = canMergeIntoPrefixCache
        ? mergeDedupeCommits(existing && existing.commits, page.commits, hardCap)
        : page.commits
      const loadedCommitCount = canMergeIntoPrefixCache
        ? mergedCommits.length
        : Math.min(hardCap, skip + page.commits.length)
      const hasMoreCommits = Boolean(page.hasMore) && loadedCommitCount < hardCap
      if (canMergeIntoPrefixCache) {
        clearGitCommitCacheForPath(pathKey)
        touchMapLru(
          gitCommitCache,
          key,
          {
            pathKey,
            headSha,
            commits: mergedCommits,
            hasMoreCommits,
            updatedAt: now(),
          },
          MAX_GIT_COMMIT_CACHE,
        )
      }
      const timelineBuckets = buildGitTimelineItems(page.commits, now())
      const gazetteLens = hostLenses.get('gazette')
      const freshCommits =
        gazetteLens && typeof gazetteLens.filterFreshCommits === 'function'
          ? await gazetteLens.filterFreshCommits(targetPath, page.commits).catch(() => [])
          : []
      return {
        ok: true,
        pathKey,
        headSha,
        commits: page.commits,
        freshCommits,
        timelineBuckets,
        loadedCommitCount,
        hasMoreCommits,
      }
    }
    for (const lens of hostLenses.values()) {
      if (lens && typeof lens.applyConfigOp === 'function') {
        const res = await lens.applyConfigOp(op, body, coreApi)
        if (res !== null && res !== undefined) return res
      }
    }
    return { ok: false, error: `未知 prismConfig 操作: ${op}` }
  }

  async function getGitDiff(body = {}) {
    if (!isActive()) return disabledReply()
    return extractGitDiff({
      rootPath: body.rootPath || body.path,
      relPath: body.relPath,
      commit: body.commit,
      fromCommit: body.fromCommit,
      toCommit: body.toCommit,
      mode: body.mode,
      pathScope: body.pathScope,
      execGit: deps.execGit,
    })
  }

  async function dispose() {
    disposed = true
    clearAllWatchers()
    dirtyKeys.clear()
    visibleRawPaths.clear()
    for (const set of activeAbortControllersByFlight.values()) {
      for (const ac of set) {
        try {
          ac.abort()
        } catch {
          /* ignore */
        }
      }
    }
    cancelledFlightKeys.clear()
    activeSessionsByFlight.clear()
    activeAbortControllersByFlight.clear()
    activeRuns.clear()
    completedRuns.clear()
    latestCompletedRunByFlight.clear()
    gitCommitCache.clear()
    await store.close().catch(() => {})
  }

  return {
    getState,
    preflight,
    generate,
    updateConfig,
    getGitDiff,
    registerHostLens,
    relocatePaths,
    syncVisibleWatchers,
    prepareFileMutation,
    onFilesMutated,
    watcherCount: () => watchers.size,
    getActiveAgentSessionIds: () => Array.from(activeAgentSessionIds),
    dispose,
  }
}

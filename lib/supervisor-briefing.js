/**
 * Host-side AI Supervisor briefing & subagent progress service (M9.5-S1).
 *
 * Responsibilities:
 * - Workspace briefing: strictly extracts the newest 3 turns of ordinary parent
 *   sessions (user instructions + completed assistant replies, never subagents)
 *   and condenses them via `ctx.llm.stream` (Flash + lowest effort) into
 *   【近期主线】 / 【已达成】 / 【待继续】.
 * - Subagent progress diagnosis (trial pipeline): extracts the opening task
 *   instruction + up to 20 tail process events + optional live stream snippet
 *   and produces a 3-line diagnosis (🎯 任务目标 / ✅ 已完成步骤 / ⏳ 当前动作与卡点).
 * - Persists results under `cache/briefing/` (disposable alongside `cache/`) and
 *   enforces a 20-second cooldown for automatic triggers so background polling
 *   never wastes tokens.
 * - Zero module-level mutable state; never writes session logs.
 */
import crypto from 'node:crypto'
import { deleteBriefing, listBriefings, readBriefing, writeBriefing } from './cache.js'
import { touchMapLru } from './bounded-map.js'

const MAX_ENTRIES = 300
import { resolveSummaryModelSpec, streamLlmText } from './card-summary.js'
import { hasHostModelCatalog, readHostModelCatalog } from './host-compat.js'
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings-schema.js'

export const BRIEFING_COOLDOWN_MS = 20000
export const BRIEFING_TIMEOUT_MS = 20000
export const WORKSPACE_BRIEFING_MAX_TURNS = 3
export const SUBAGENT_TAIL_EVENTS_LIMIT = 20

const BRIEFING_USER_CHARS_MAX = 1200
const BRIEFING_ASSISTANT_CHARS_MAX = 3500
const BRIEFING_TOTAL_INPUT_MAX = 18000
const SUBAGENT_TASK_CHARS_MAX = 2000
const SUBAGENT_ARG_CHARS_MAX = 160
const SUBAGENT_RESULT_CHARS_MAX = 160
const SUBAGENT_ASSISTANT_CHARS_MAX = 400
const SUBAGENT_STEER_CHARS_MAX = 240
const SUBAGENT_LIVE_CHARS_MAX = 500
const BRIEFING_MAX_TOKENS = 480

export const DEFAULT_WORKSPACE_BRIEFING_PROMPT = [
  '你是一个本地工作区总管助手。请仅根据下面提供的最近 3 轮普通父会话问答，生成 150–300 字的工作区进展简报。',
  '严格遵守以下格式要求：',
  '1. 使用与原对话一致的语言，不要任何寒暄或开场白；',
  '2. 仅输出纯文本，不要使用 Markdown 标题符号或代码块；',
  '3. 固定输出以下三段（每段以指定方括号标签开头，段间空一行）：',
  '【近期主线】用 1–2 句话说明用户近期核心目标与聚焦任务；',
  '【已达成】用 1–3 条要点概括已确认的改动、决定或结果（提到关键文件名或验证结论）；',
  '【待继续】用 1 句话概括接下来要继续处理或待用户确认的事项（若已全部完成则写“当前主线轮次暂无明显遗留事项”）。',
].join('\n')

export const DEFAULT_SUBAGENT_PROGRESS_PROMPT = [
  '你是一个子智能体状态诊断助手。请根据子智能体的开篇任务指令与最近的过程事件/实时输出，生成 80–150 字的三行进度诊断。',
  '严格遵守以下格式要求：',
  '1. 使用与原内容一致的语言，不要寒暄，不要使用 Markdown 符号；',
  '2. 固定输出以下三行（每行必须保留对应前缀）：',
  '🎯 任务目标：一句话概括该子智能体被委派的核心任务',
  '✅ 已完成步骤：简述已经完成的排查、修改或命令执行',
  '⏳ 当前动作与卡点：说明此刻正在执行什么，是否遇到报错、等待或阻塞（若已结束则说明最终收尾状态）',
].join('\n')

function sha1(value) {
  return crypto
    .createHash('sha1')
    .update(String(value == null ? '' : value))
    .digest('hex')
}

function eventOf(record) {
  if (!record || typeof record !== 'object') return null
  if (record.type === 'event' && record.event && typeof record.event === 'object') return record.event
  if (typeof record.type === 'string') return record
  return null
}

function recordSeq(record, event) {
  const raw = event && event.seq !== undefined && event.seq !== null ? event.seq : record && record.seq
  const num = Number(raw)
  return Number.isFinite(num) ? num : null
}

function recordTime(record, event) {
  const raw = (event && event.time) || (record && record.time) || 0
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

function textFromContent(blocks) {
  if (typeof blocks === 'string') return blocks.replace(/\r\n?/g, '\n').trim()
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    if (block.text) parts.push(block.text)
  }
  return parts.join('\n').replace(/\r\n?/g, '\n').trim()
}

function clipText(value, maxChars) {
  const text = String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .trim()
  if (!text) return ''
  if (text.length <= maxChars) return text
  return text.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…'
}

function compactOneLine(value, maxChars) {
  const text = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return ''
  if (text.length <= maxChars) return text
  return text.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…'
}

function compactJsonArgs(args, maxChars) {
  if (args === undefined || args === null) return ''
  if (typeof args === 'string') return compactOneLine(args, maxChars)
  try {
    return compactOneLine(JSON.stringify(args), maxChars)
  } catch {
    return compactOneLine(String(args), maxChars)
  }
}

export function workspaceBriefingSlotKey(workspaceId, sessionId = null) {
  const wsId = String(workspaceId || '').trim()
  const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : 'all'
  return `ws|${wsId}|${sid}`
}

export function subagentProgressSlotKey(workspaceId, subagentId) {
  const wsId = String(workspaceId || '').trim()
  const sid = String(subagentId || '').trim()
  return `sub|${wsId}|${sid}`
}

/**
 * Extract the newest `maxTurns` (default 3) turns of ordinary parent sessions.
 * Only pairs real user instructions (`!source || source.kind === 'user'`) with
 * completed `assistant/message` text blocks, skipping reasoning and tool blocks.
 */
export function extractRecentParentTurns(sessionPages, options = {}) {
  const maxTurns = Math.max(1, Math.floor(Number(options.maxTurns) || WORKSPACE_BRIEFING_MAX_TURNS))
  const allTurns = []

  for (const page of Array.isArray(sessionPages) ? sessionPages : []) {
    if (!page || typeof page !== 'object') continue
    const sessionId = String(page.sessionId || '')
    const sessionTitle = String(page.title || sessionId || '未命名会话').trim()
    const fallbackTime = Number(page.updatedAt) || 0
    const records = Array.isArray(page.records) ? page.records : []

    let currentTurn = null
    const flushTurn = () => {
      if (!currentTurn) return
      if (currentTurn.userText || currentTurn.assistantText) {
        allTurns.push(currentTurn)
      }
      currentTurn = null
    }

    for (const record of records) {
      const event = eventOf(record)
      if (!event || typeof event.type !== 'string') continue
      const seq = recordSeq(record, event)
      const ts = recordTime(record, event) || fallbackTime

      if (event.type === 'user/message') {
        const data = event.data && typeof event.data === 'object' ? event.data : null
        if (!data) continue
        const sourceKind = data.source && typeof data.source === 'object' ? data.source.kind : null
        if (sourceKind && sourceKind !== 'user') continue
        const userText = textFromContent(data.content)
        if (!userText) continue
        flushTurn()
        currentTurn = {
          sessionId,
          sessionTitle,
          userSeq: seq,
          assistantSeq: null,
          seq: seq ?? 0,
          timestamp: ts,
          userText,
          assistantText: '',
        }
        continue
      }

      if (event.type === 'assistant/message') {
        const data = event.data && typeof event.data === 'object' ? event.data : null
        if (!data) continue
        const message = data.message && typeof data.message === 'object' ? data.message : null
        const assistantText = textFromContent(message ? message.content : data.content)
        if (!assistantText) continue
        if (!currentTurn) {
          currentTurn = {
            sessionId,
            sessionTitle,
            userSeq: null,
            assistantSeq: seq,
            seq: seq ?? 0,
            timestamp: ts,
            userText: '',
            assistantText,
          }
        } else {
          currentTurn.assistantText = assistantText
          currentTurn.assistantSeq = seq
          if (seq !== null) currentTurn.seq = seq
          if (ts > currentTurn.timestamp) currentTurn.timestamp = ts
        }
      }
    }
    flushTurn()
  }

  allTurns.sort((left, right) => {
    if (right.timestamp !== left.timestamp) return right.timestamp - left.timestamp
    if ((right.seq || 0) !== (left.seq || 0)) return (right.seq || 0) - (left.seq || 0)
    return String(right.sessionId).localeCompare(String(left.sessionId))
  })

  const selected = allTurns.slice(0, maxTurns).reverse()
  const blocks = []
  let totalChars = 0
  for (let index = 0; index < selected.length; index += 1) {
    const turn = selected[index]
    const u = clipText(turn.userText, BRIEFING_USER_CHARS_MAX)
    const a = clipText(turn.assistantText, BRIEFING_ASSISTANT_CHARS_MAX)
    const part = [
      `[轮次 ${index + 1} · 会话: ${turn.sessionTitle}]`,
      `用户指令: ${u || '(无用户文本)'}`,
      `AI 回复: ${a || '(暂无已完成回复)'}`,
    ].join('\n')
    if (totalChars + part.length > BRIEFING_TOTAL_INPUT_MAX && blocks.length > 0) {
      const remaining = Math.max(200, BRIEFING_TOTAL_INPUT_MAX - totalChars)
      blocks.push(clipText(part, remaining))
      totalChars += remaining
      break
    }
    blocks.push(part)
    totalChars += part.length
  }

  const promptInput = blocks.join('\n\n')
  const latestSeqKey = selected.map((turn) => `${turn.sessionId}:${turn.seq ?? ''}`).join(',')
  const contentHash = sha1(
    selected
      .map(
        (turn) =>
          `${turn.sessionId}|${turn.seq ?? ''}|${turn.userText.slice(0, 1200)}|${turn.assistantText.slice(0, 2000)}`,
      )
      .join('\n'),
  )

  return {
    turns: selected,
    latestSeqKey,
    turnCount: selected.length,
    contentHash,
    promptInput,
  }
}

/**
 * Extract the subagent's opening task prompt + up to `maxTailEvents` (default 20)
 * recent process events + live streaming snippet.
 */
export function extractSubagentProgressContext(firstRecords, latestRecords, liveEntry = null, meta = {}) {
  const maxTailEvents = Math.max(1, Math.floor(Number(meta.maxTailEvents) || SUBAGENT_TAIL_EVENTS_LIMIT))
  const firstList = Array.isArray(firstRecords) ? firstRecords : []
  const tailList = Array.isArray(latestRecords) ? latestRecords : []

  let openingPrompt = ''
  let openingSeq = null
  const findOpening = (list, requireUserSource) => {
    for (const record of list) {
      const event = eventOf(record)
      if (!event || event.type !== 'user/message') continue
      const data = event.data && typeof event.data === 'object' ? event.data : null
      if (!data) continue
      const sourceKind = data.source && typeof data.source === 'object' ? data.source.kind : null
      if (requireUserSource && sourceKind && sourceKind !== 'user') continue
      const text = textFromContent(data.content)
      if (text) {
        return { text, seq: recordSeq(record, event) }
      }
    }
    return null
  }

  const found =
    findOpening(firstList, true) ||
    findOpening(firstList, false) ||
    findOpening(tailList, true) ||
    findOpening(tailList, false)
  if (found) {
    openingPrompt = clipText(found.text, SUBAGENT_TASK_CHARS_MAX)
    openingSeq = found.seq
  } else {
    openingPrompt = clipText(meta.subagentLabel || meta.title || '', SUBAGENT_TASK_CHARS_MAX)
  }

  const eventEntries = []
  let maxSeq = null
  for (let index = 0; index < tailList.length; index += 1) {
    const record = tailList[index]
    const event = eventOf(record)
    if (!event || typeof event.type !== 'string') continue
    const seq = recordSeq(record, event)
    if (seq !== null && (maxSeq === null || seq > maxSeq)) maxSeq = seq
    const data = event.data && typeof event.data === 'object' ? event.data : {}

    if (event.type === 'tool/call') {
      const toolName = String(data.name || 'tool')
      const args = compactJsonArgs(data.arguments, SUBAGENT_ARG_CHARS_MAX)
      eventEntries.push(`[工具调用] ${toolName}(${args})`)
      continue
    }
    if (event.type === 'tool/result') {
      const message = data.message && typeof data.message === 'object' ? data.message : {}
      const isError = message.isError === true || Boolean(data.error)
      const snippet = compactOneLine(
        textFromContent(message.content || data.content || data.error),
        SUBAGENT_RESULT_CHARS_MAX,
      )
      eventEntries.push(`[工具结果] ${isError ? 'ERROR' : 'OK'}: ${snippet || '(空)'}`)
      continue
    }
    if (event.type === 'assistant/message') {
      const message = data.message && typeof data.message === 'object' ? data.message : null
      const text = compactOneLine(
        textFromContent(message ? message.content : data.content),
        SUBAGENT_ASSISTANT_CHARS_MAX,
      )
      if (text) eventEntries.push(`[阶段输出] ${text}`)
      continue
    }
    if (event.type === 'user/message') {
      if (openingSeq !== null && seq === openingSeq) continue
      const text = compactOneLine(textFromContent(data.content), SUBAGENT_STEER_CHARS_MAX)
      if (text && text !== compactOneLine(openingPrompt, SUBAGENT_STEER_CHARS_MAX)) {
        eventEntries.push(`[追加指令] ${text}`)
      }
    }
  }

  const tailLines = eventEntries.slice(-maxTailEvents)

  let liveSnippet = ''
  if (liveEntry && typeof liveEntry === 'object') {
    const parts = []
    for (const row of Array.isArray(liveEntry.process) ? liveEntry.process.slice(-4) : []) {
      if (!row || typeof row !== 'object') continue
      const line = compactOneLine(`${row.label || row.kind || ''}: ${row.detail || ''}`, 140)
      if (line) parts.push(line)
    }
    if (typeof liveEntry.text === 'string' && liveEntry.text.trim()) {
      parts.push(compactOneLine(liveEntry.text, 300))
    }
    liveSnippet = clipText(parts.join(' | '), SUBAGENT_LIVE_CHARS_MAX)
  }

  const stateTags = [
    meta.running ? '运行中' : '非运行中',
    meta.pending ? '等待审批/提问' : '',
    meta.error ? '最近步骤报错' : '',
  ]
    .filter(Boolean)
    .join(' · ')

  const titleLine = [meta.subagentLabel || meta.title || meta.sessionId || '子智能体', meta.subagentName || '']
    .filter(Boolean)
    .join(' / ')

  const promptSections = [
    `[子智能体] ${titleLine}${stateTags ? ` (${stateTags})` : ''}`,
    `[开篇任务指令]\n${openingPrompt || '(未读取到开篇指令)'}`,
    `[最近过程事件 (${tailLines.length})]\n${tailLines.length > 0 ? tailLines.join('\n') : '(暂无记录事件)'}`,
  ]
  if (liveSnippet) {
    promptSections.push(`[当前实时输出]\n${liveSnippet}`)
  }

  const promptInput = promptSections.join('\n\n')
  const liveBucket =
    meta.running && liveEntry && Number.isFinite(Number(liveEntry.updatedAt))
      ? Math.floor(Number(liveEntry.updatedAt) / 5000)
      : 0
  const contentHash = sha1(
    [openingPrompt, tailLines.join('\n'), liveSnippet, stateTags, String(maxSeq ?? ''), String(liveBucket)].join('|'),
  )

  return {
    taskPrompt: openingPrompt,
    tailLines,
    liveSnippet,
    latestSeq: maxSeq,
    contentHash,
    promptInput,
  }
}

/**
 * Host supervisor briefing service factory. Zero module-level mutable state.
 */
export function createSupervisorBriefingService(deps = {}) {
  const getLlm = typeof deps.llm === 'function' ? deps.llm : () => deps.llm || null
  const getModelController =
    typeof deps.modelController === 'function' ? deps.modelController : () => deps.modelController || null
  const getSessionController =
    typeof deps.sessionController === 'function' ? deps.sessionController : () => deps.sessionController || null
  const loadSettings =
    typeof deps.readSettings === 'function' ? deps.readSettings : async () => sanitizeSettings(DEFAULT_SETTINGS)
  const resolveBriefingContext =
    typeof deps.resolveBriefingContext === 'function' ? deps.resolveBriefingContext : async () => null
  const readDiskBriefing = typeof deps.readBriefing === 'function' ? deps.readBriefing : readBriefing
  const writeDiskBriefing = typeof deps.writeBriefing === 'function' ? deps.writeBriefing : writeBriefing
  const listDiskBriefings = typeof deps.listBriefings === 'function' ? deps.listBriefings : listBriefings
  const deleteDiskBriefing = typeof deps.deleteBriefing === 'function' ? deps.deleteBriefing : deleteBriefing
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const onUsage = typeof deps.onUsage === 'function' ? deps.onUsage : null
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const timeoutMs =
    typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? Math.floor(deps.timeoutMs)
      : BRIEFING_TIMEOUT_MS
  const cooldownMs =
    typeof deps.cooldownMs === 'number' && Number.isFinite(deps.cooldownMs) && deps.cooldownMs >= 0
      ? Math.floor(deps.cooldownMs)
      : BRIEFING_COOLDOWN_MS

  const entries = new Map()
  const queue = []
  const queuedKeys = new Set()
  let activeJob = null
  let activeSlotKey = null
  let activeJobSessionIds = []
  let activeAbort = null
  function isProtectedEntry(val, key) {
    return Boolean(
      activeSlotKey === key || (val && (val.status === 'pending' || val.status === 'running')) || queuedKeys.has(key),
    )
  }
  function setEntry(key, value) {
    touchMapLru(entries, key, value, MAX_ENTRIES, isProtectedEntry)
  }
  let revisionCounter = 0
  let disposed = false
  let cachedSettingsAi = Object.assign({}, DEFAULT_SETTINGS.ai)
  let cachedCatalog = null
  let catalogLoadedAt = 0

  function bumpRevision() {
    revisionCounter += 1
  }

  function safeLog(fields) {
    try {
      onLog(Object.assign({ event: 'supervisor-briefing' }, fields))
    } catch {
      /* Logging is best effort. */
    }
  }

  async function refreshSettings() {
    try {
      const loaded = sanitizeSettings(await loadSettings())
      cachedSettingsAi = Object.assign({}, DEFAULT_SETTINGS.ai, loaded.ai)
    } catch {
      /* Keep last known settings. */
    }
    return cachedSettingsAi
  }

  async function refreshCatalog(force = false) {
    const fresh = cachedCatalog && !force && now() - catalogLoadedAt < 60000
    if (fresh) return cachedCatalog
    if (!hasHostModelCatalog({ modelController: getModelController, sessionController: getSessionController })) {
      return cachedCatalog
    }
    try {
      cachedCatalog = await readHostModelCatalog({
        modelController: getModelController,
        sessionController: getSessionController,
      })
      catalogLoadedAt = now()
    } catch {
      /* Catalog fetch failure falls back to configured/default fields. */
    }
    return cachedCatalog
  }

  function hydrateRecord(item) {
    if (!item || typeof item !== 'object' || typeof item.slotKey !== 'string' || !item.slotKey) return null
    if (typeof item.text !== 'string' || !item.text.trim()) return null
    return {
      slotKey: item.slotKey,
      kind: item.kind === 'subagent' ? 'subagent' : 'workspace',
      workspaceId: String(item.workspaceId || ''),
      sessionId: item.sessionId ? String(item.sessionId) : null,
      subagentId: item.subagentId ? String(item.subagentId) : null,
      status: 'ready',
      text: item.text.trim(),
      error: null,
      fingerprint: String(item.fingerprint || ''),
      sourceStamp: String(item.sourceStamp || ''),
      turnCount: Number.isFinite(Number(item.turnCount)) ? Number(item.turnCount) : 0,
      updatedAt: Number(item.updatedAt) || 0,
      lastAttemptAt: Number(item.updatedAt) || 0,
    }
  }

  async function ensureEntry(slotKey) {
    if (entries.has(slotKey)) return entries.get(slotKey)
    const disk = await readDiskBriefing(slotKey)
    const hydrated = hydrateRecord(disk)
    if (hydrated) {
      setEntry(slotKey, hydrated)
      return hydrated
    }
    return null
  }

  function publicEntry(entry, currentStamp = '', hasSource = true) {
    const at = now()
    if (!entry) {
      return {
        status: hasSource ? 'idle' : 'empty',
        text: null,
        error: null,
        turnCount: 0,
        updatedAt: null,
        cooldownRemainingMs: 0,
        stale: false,
      }
    }
    const remaining = entry.lastAttemptAt ? Math.max(0, cooldownMs - (at - entry.lastAttemptAt)) : 0
    const stale = Boolean(
      hasSource && entry.status === 'ready' && currentStamp && entry.sourceStamp && entry.sourceStamp !== currentStamp,
    )
    return {
      status: entry.status,
      text: entry.text || null,
      error: entry.error || null,
      turnCount: Number(entry.turnCount) || 0,
      updatedAt: entry.updatedAt || null,
      cooldownRemainingMs: remaining,
      stale,
    }
  }

  function workspaceSourceStamp(parentSessions) {
    return (Array.isArray(parentSessions) ? parentSessions : [])
      .map((item) => `${item.sessionId}:${item.asOfSeq ?? item.updatedAt ?? 0}`)
      .join('|')
  }

  function subagentSourceStamp(sub) {
    if (!sub) return ''
    const liveAt =
      sub.live && Number.isFinite(Number(sub.live.updatedAt)) ? Math.floor(Number(sub.live.updatedAt) / 5000) : 0
    return `${sub.asOfSeq ?? sub.updatedAt ?? 0}:${sub.running ? 1 : 0}:${sub.pending ? 1 : 0}:${sub.error ? 1 : 0}:${liveAt}`
  }

  async function start() {
    if (disposed) return
    await refreshSettings()
    await refreshCatalog(false)
    try {
      const diskItems = await listDiskBriefings()
      let loadedAny = false
      for (const item of Array.isArray(diskItems) ? diskItems : []) {
        const hydrated = hydrateRecord(item)
        if (!hydrated || entries.has(hydrated.slotKey)) continue
        setEntry(hydrated.slotKey, hydrated)
        loadedAny = true
      }
      if (loadedAny && !disposed) bumpRevision()
    } catch {
      /* Missing or unreadable cache dir starts empty. */
    }
  }

  async function fetchSessionEvents(sessionId, query) {
    const controller = getSessionController()
    if (!controller || typeof controller.events !== 'function' || !sessionId) return []
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 8000)
    if (timer.unref) timer.unref()
    try {
      const page = await controller.events(
        Object.assign({ address: { kind: 'session', sessionId } }, query),
        abort.signal,
      )
      return page && Array.isArray(page.records) ? page.records : []
    } catch {
      return []
    } finally {
      clearTimeout(timer)
    }
  }

  async function executeJob(job) {
    if (disposed) return
    const startedAt = now()
    const abort = new AbortController()
    activeAbort = abort
    activeJobSessionIds = [job.sessionId, job.subagentId].filter(Boolean).map((x) => String(x).trim())
    const isPurgedAbort = () => disposed || (abort.signal.aborted && abort.signal.reason === 'purged')
    const timer = setTimeout(() => abort.abort('timeout'), timeoutMs)
    if (timer.unref) timer.unref()

    try {
      const result = await streamLlmText({
        llm: getLlm(),
        spec: job.spec,
        systemPrompt: job.systemPrompt,
        userText: job.promptInput,
        maxTokens: BRIEFING_MAX_TOKENS,
        purpose: 'supervisor-briefing',
        signal: abort.signal,
        onUsage,
        usageMeta: {
          kind: 'supervisor-briefing',
          workspaceId: String(job.workspaceId || ''),
          sessionId: String(job.sessionId || ''),
        },
        now,
      })
      if (isPurgedAbort()) return
      const existing = entries.get(job.slotKey) || {}
      if (!result.ok) {
        setEntry(job.slotKey, {
          slotKey: job.slotKey,
          kind: job.kind,
          workspaceId: job.workspaceId,
          sessionId: job.sessionId || null,
          subagentId: job.subagentId || null,
          status: 'failed',
          text: existing.text || null,
          error: result.code,
          fingerprint: job.fingerprint,
          sourceStamp: job.sourceStamp,
          turnCount: job.turnCount || 0,
          updatedAt: existing.updatedAt || null,
          lastAttemptAt: now(),
        })
        safeLog({
          kind: job.kind,
          workspaceId: job.workspaceId,
          ...(job.sessionId ? { sessionId: job.sessionId } : {}),
          ...(job.subagentId ? { subagentId: job.subagentId } : {}),
          code: result.code,
          ms: Math.max(0, now() - startedAt),
        })
        bumpRevision()
        return
      }

      const completedAt = now()
      const record = {
        slotKey: job.slotKey,
        kind: job.kind,
        workspaceId: job.workspaceId,
        sessionId: job.sessionId || null,
        subagentId: job.subagentId || null,
        sourceSessionIds: Array.isArray(job.sourceSessionIds) ? job.sourceSessionIds : undefined,
        text: result.text,
        fingerprint: job.fingerprint,
        sourceStamp: job.sourceStamp,
        turnCount: job.turnCount || 0,
        updatedAt: completedAt,
      }
      if (isPurgedAbort()) return
      setEntry(job.slotKey, {
        ...record,
        status: 'ready',
        error: null,
        lastAttemptAt: completedAt,
      })
      await writeDiskBriefing(job.slotKey, record).catch(() => {})
      if (isPurgedAbort()) {
        entries.delete(job.slotKey)
        await Promise.resolve(deleteDiskBriefing(job.slotKey)).catch(() => {})
        return
      }
      safeLog({
        kind: job.kind,
        workspaceId: job.workspaceId,
        ...(job.sessionId ? { sessionId: job.sessionId } : {}),
        ...(job.subagentId ? { subagentId: job.subagentId } : {}),
        code: 'ok',
        ms: Math.max(0, completedAt - startedAt),
      })
      bumpRevision()
    } finally {
      clearTimeout(timer)
      if (activeAbort === abort) {
        activeAbort = null
        activeJobSessionIds = []
      }
    }
  }

  function drainQueue() {
    if (disposed || activeJob || queue.length === 0) return
    const next = queue.shift()
    queuedKeys.delete(next.slotKey)
    activeSlotKey = next.slotKey
    activeJob = executeJob(next)
      .catch(() => {})
      .finally(() => {
        activeJob = null
        activeSlotKey = null
        if (!disposed) drainQueue()
      })
  }

  function enqueueJob(job) {
    const existing = entries.get(job.slotKey) || {}
    setEntry(job.slotKey, {
      slotKey: job.slotKey,
      kind: job.kind,
      workspaceId: job.workspaceId,
      sessionId: job.sessionId || null,
      subagentId: job.subagentId || null,
      sourceSessionIds: Array.isArray(job.sourceSessionIds) ? job.sourceSessionIds : undefined,
      status: 'pending',
      text: existing.text || null,
      error: null,
      fingerprint: job.fingerprint,
      sourceStamp: job.sourceStamp,
      turnCount: job.turnCount || 0,
      updatedAt: existing.updatedAt || null,
      lastAttemptAt: now(),
    })
    bumpRevision()
    if (queuedKeys.has(job.slotKey)) {
      const idx = queue.findIndex((item) => item.slotKey === job.slotKey)
      if (idx >= 0) queue[idx] = job
    } else {
      queuedKeys.add(job.slotKey)
      queue.push(job)
    }
    drainQueue()
  }

  /**
   * Read-only projection for the Left Column Briefing tab.
   * Never performs LLM calls.
   */
  async function getState({ workspaceId, sessionId, includeArchived = false } = {}) {
    if (disposed) {
      return {
        workspace: null,
        focusedSessionId: null,
        briefing: publicEntry(null, '', false),
        subagents: [],
        revision: revisionCounter,
      }
    }
    const ctx = await resolveBriefingContext(workspaceId, { sessionId, includeArchived: includeArchived === true })
    if (!ctx || !ctx.workspace) {
      return {
        workspace: null,
        focusedSessionId: null,
        briefing: publicEntry(null, '', false),
        subagents: [],
        revision: revisionCounter,
      }
    }
    const wsSlotKey = workspaceBriefingSlotKey(ctx.workspace.id, ctx.focusedSessionId)
    const wsEntry = await ensureEntry(wsSlotKey)
    const wsStamp = workspaceSourceStamp(ctx.parentSessions)
    const hasParentSessions = Array.isArray(ctx.parentSessions) && ctx.parentSessions.length > 0
    const briefing = publicEntry(wsEntry, wsStamp, hasParentSessions)

    const subagents = []
    for (const sub of Array.isArray(ctx.subagents) ? ctx.subagents : []) {
      const subSlotKey = subagentProgressSlotKey(ctx.workspace.id, sub.sessionId)
      const subEntry = await ensureEntry(subSlotKey)
      const subStamp = subagentSourceStamp(sub)
      subagents.push({
        sessionId: sub.sessionId,
        title: sub.title || null,
        subagentLabel: sub.subagentLabel || null,
        subagentName: sub.subagentName || null,
        parentSessionId: sub.parentSessionId || null,
        parentTitle: sub.parentTitle || null,
        rootSessionId: sub.rootSessionId || null,
        depth: sub.depth || 1,
        running: sub.running === true,
        pending: sub.pending === true,
        error: sub.error === true,
        updatedAt: sub.updatedAt || 0,
        progress: publicEntry(subEntry, subStamp, true),
      })
    }

    return {
      workspace: ctx.workspace,
      focusedSessionId: ctx.focusedSessionId || null,
      briefing,
      subagents,
      revision: revisionCounter,
    }
  }

  /**
   * On-demand request to generate/refresh either:
   * - `kind: 'workspace'` (recent 3 turns of ordinary parent sessions)
   * - `kind: 'subagent'` (opening task instruction + 20 tail events + live)
   */
  async function requestBriefing({
    kind = 'workspace',
    workspaceId,
    sessionId,
    subagentId,
    includeArchived = false,
    mode = 'auto',
    force = false,
  } = {}) {
    if (disposed) return { status: 'disabled', throttled: false, cooldownRemainingMs: 0 }
    const id = String(workspaceId || '').trim()
    if (!id) throw new Error('缺少 workspaceId')
    const targetKind = kind === 'subagent' ? 'subagent' : 'workspace'
    const triggerMode = mode === 'manual' ? 'manual' : 'auto'
    const forceRun = force === true

    const ctx = await resolveBriefingContext(id, {
      sessionId: typeof sessionId === 'string' ? sessionId : undefined,
      includeArchived: includeArchived === true,
    })
    if (!ctx || !ctx.workspace) {
      return { status: 'empty', throttled: false, cooldownRemainingMs: 0, entry: publicEntry(null, '', false) }
    }

    const settingsAi = await refreshSettings()
    const catalog = await refreshCatalog(false)
    const spec = resolveSummaryModelSpec(settingsAi, catalog)

    if (targetKind === 'subagent') {
      const targetSubId = String(subagentId || '').trim()
      if (!targetSubId) throw new Error('缺少 subagentId')
      const sub = (Array.isArray(ctx.subagents) ? ctx.subagents : []).find((item) => item.sessionId === targetSubId)
      if (!sub) {
        return { status: 'empty', throttled: false, cooldownRemainingMs: 0, entry: publicEntry(null, '', false) }
      }
      const slotKey = subagentProgressSlotKey(ctx.workspace.id, sub.sessionId)
      const existing = await ensureEntry(slotKey)
      const subStamp = subagentSourceStamp(sub)

      if (existing && existing.status === 'pending') {
        return {
          status: 'pending',
          deduped: true,
          throttled: false,
          cooldownRemainingMs: 0,
          entry: publicEntry(existing, subStamp, true),
        }
      }

      const [firstRecords, latestRecords] = await Promise.all([
        fetchSessionEvents(sub.sessionId, { throughSeq: 40, maxMessages: 20 }),
        fetchSessionEvents(sub.sessionId, { maxMessages: 30 }),
      ])
      const extracted = extractSubagentProgressContext(firstRecords, latestRecords, sub.live, sub)
      if (!extracted.taskPrompt && extracted.tailLines.length === 0 && !extracted.liveSnippet) {
        const emptyEntry = {
          slotKey,
          kind: 'subagent',
          workspaceId: ctx.workspace.id,
          sessionId: ctx.focusedSessionId || null,
          subagentId: sub.sessionId,
          status: 'empty',
          text: null,
          error: null,
          fingerprint: '',
          sourceStamp: subStamp,
          turnCount: 0,
          updatedAt: null,
          lastAttemptAt: existing ? existing.lastAttemptAt : 0,
        }
        setEntry(slotKey, emptyEntry)
        return {
          status: 'empty',
          throttled: false,
          cooldownRemainingMs: 0,
          entry: publicEntry(emptyEntry, subStamp, false),
        }
      }

      const systemPrompt = DEFAULT_SUBAGENT_PROGRESS_PROMPT
      const fingerprint = sha1(
        [slotKey, extracted.contentHash, spec.provider, spec.model, spec.reasoningEffort, systemPrompt].join('|'),
      )

      if (existing && existing.status === 'ready' && existing.fingerprint === fingerprint && !forceRun) {
        return {
          status: 'ready',
          deduped: true,
          throttled: false,
          cooldownRemainingMs: 0,
          entry: publicEntry(existing, subStamp, true),
        }
      }
      const remaining =
        existing && existing.lastAttemptAt ? Math.max(0, cooldownMs - (now() - existing.lastAttemptAt)) : 0
      if (triggerMode === 'auto' && !forceRun && remaining > 0) {
        return {
          status: existing.status || 'idle',
          throttled: true,
          cooldownRemainingMs: remaining,
          entry: publicEntry(existing, subStamp, true),
        }
      }
      if (
        triggerMode === 'auto' &&
        !forceRun &&
        existing &&
        existing.status === 'failed' &&
        existing.fingerprint === fingerprint
      ) {
        return {
          status: 'failed',
          deduped: true,
          throttled: false,
          cooldownRemainingMs: remaining,
          entry: publicEntry(existing, subStamp, true),
        }
      }

      enqueueJob({
        slotKey,
        kind: 'subagent',
        workspaceId: ctx.workspace.id,
        sessionId: ctx.focusedSessionId || null,
        subagentId: sub.sessionId,
        spec,
        systemPrompt,
        promptInput: extracted.promptInput,
        fingerprint,
        sourceStamp: subStamp,
        turnCount: extracted.tailLines.length,
      })
      return {
        status: 'queued',
        throttled: false,
        cooldownRemainingMs: 0,
        entry: publicEntry(entries.get(slotKey), subStamp, true),
      }
    }

    // Workspace briefing (strictly parent sessions, recent 3 turns).
    const slotKey = workspaceBriefingSlotKey(ctx.workspace.id, ctx.focusedSessionId)
    const existing = await ensureEntry(slotKey)
    const wsStamp = workspaceSourceStamp(ctx.parentSessions)

    if (existing && existing.status === 'pending') {
      return {
        status: 'pending',
        deduped: true,
        throttled: false,
        cooldownRemainingMs: 0,
        entry: publicEntry(existing, wsStamp, true),
      }
    }

    const parentSessions = Array.isArray(ctx.parentSessions) ? ctx.parentSessions : []
    if (parentSessions.length === 0) {
      const emptyEntry = {
        slotKey,
        kind: 'workspace',
        workspaceId: ctx.workspace.id,
        sessionId: ctx.focusedSessionId || null,
        subagentId: null,
        status: 'empty',
        text: null,
        error: null,
        fingerprint: '',
        sourceStamp: wsStamp,
        turnCount: 0,
        updatedAt: null,
        lastAttemptAt: existing ? existing.lastAttemptAt : 0,
      }
      setEntry(slotKey, emptyEntry)
      return {
        status: 'empty',
        throttled: false,
        cooldownRemainingMs: 0,
        entry: publicEntry(emptyEntry, wsStamp, false),
      }
    }

    const pages = await Promise.all(
      parentSessions.map(async (parent) => ({
        sessionId: parent.sessionId,
        title: parent.title,
        updatedAt: parent.updatedAt,
        records: await fetchSessionEvents(parent.sessionId, { maxMessages: 30 }),
      })),
    )
    const extracted = extractRecentParentTurns(pages, { maxTurns: WORKSPACE_BRIEFING_MAX_TURNS })
    if (extracted.turnCount === 0 || !extracted.promptInput) {
      const emptyEntry = {
        slotKey,
        kind: 'workspace',
        workspaceId: ctx.workspace.id,
        sessionId: ctx.focusedSessionId || null,
        subagentId: null,
        status: 'empty',
        text: null,
        error: null,
        fingerprint: '',
        sourceStamp: wsStamp,
        turnCount: 0,
        updatedAt: null,
        lastAttemptAt: existing ? existing.lastAttemptAt : 0,
      }
      setEntry(slotKey, emptyEntry)
      return {
        status: 'empty',
        throttled: false,
        cooldownRemainingMs: 0,
        entry: publicEntry(emptyEntry, wsStamp, false),
      }
    }

    const sourceSessionIds = Array.from(
      new Set(
        pages
          .map((p) => (p && p.sessionId ? String(p.sessionId).trim() : ''))
          .filter(Boolean)
          .concat(ctx.focusedSessionId ? [String(ctx.focusedSessionId).trim()] : []),
      ),
    )

    const systemPrompt = DEFAULT_WORKSPACE_BRIEFING_PROMPT
    const fingerprint = sha1(
      [slotKey, extracted.contentHash, spec.provider, spec.model, spec.reasoningEffort, systemPrompt].join('|'),
    )

    const latestExisting = entries.get(slotKey) || existing
    if (
      latestExisting &&
      latestExisting.status === 'ready' &&
      latestExisting.fingerprint === fingerprint &&
      !forceRun
    ) {
      return {
        status: 'ready',
        deduped: true,
        throttled: false,
        cooldownRemainingMs: 0,
        entry: publicEntry(latestExisting, wsStamp, true),
      }
    }
    if (latestExisting && latestExisting.status === 'pending' && latestExisting.fingerprint === fingerprint) {
      return {
        status: 'pending',
        deduped: true,
        throttled: false,
        cooldownRemainingMs: 0,
        entry: publicEntry(latestExisting, wsStamp, true),
      }
    }
    const remaining =
      latestExisting && latestExisting.lastAttemptAt
        ? Math.max(0, cooldownMs - (now() - latestExisting.lastAttemptAt))
        : 0
    if (triggerMode === 'auto' && !forceRun && remaining > 0) {
      return {
        status: latestExisting.status || 'idle',
        throttled: true,
        cooldownRemainingMs: remaining,
        entry: publicEntry(latestExisting, wsStamp, true),
      }
    }
    if (
      triggerMode === 'auto' &&
      !forceRun &&
      latestExisting &&
      latestExisting.status === 'failed' &&
      latestExisting.fingerprint === fingerprint
    ) {
      return {
        status: 'failed',
        deduped: true,
        throttled: false,
        cooldownRemainingMs: remaining,
        entry: publicEntry(latestExisting, wsStamp, true),
      }
    }

    enqueueJob({
      slotKey,
      kind: 'workspace',
      workspaceId: ctx.workspace.id,
      sessionId: ctx.focusedSessionId || null,
      subagentId: null,
      sourceSessionIds,
      spec,
      systemPrompt,
      promptInput: extracted.promptInput,
      fingerprint,
      sourceStamp: wsStamp,
      turnCount: extracted.turnCount,
    })
    return {
      status: 'queued',
      throttled: false,
      cooldownRemainingMs: 0,
      entry: publicEntry(entries.get(slotKey), wsStamp, true),
    }
  }

  /** Evict cached workspace/subagent briefings (memory + disk, including LRU-evicted disk files) for permanently purged sessions. */
  async function purgeSessions(sessionIds) {
    const idSet = new Set(
      (Array.isArray(sessionIds) ? sessionIds : sessionIds ? [sessionIds] : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean),
    )
    if (idSet.size === 0) return { purgedCount: 0 }
    const keysToDelete = new Set()
    const entryMatchesAnySession = (obj) => {
      if (!obj || typeof obj !== 'object') return false
      const sid = obj.sessionId ? String(obj.sessionId).trim() : ''
      const subId = obj.subagentId ? String(obj.subagentId).trim() : ''
      if ((sid && idSet.has(sid)) || (subId && idSet.has(subId))) return true
      if (Array.isArray(obj.sourceSessionIds)) {
        for (const s of obj.sourceSessionIds) {
          const clean = String(s || '').trim()
          if (clean && idSet.has(clean)) return true
        }
      }
      return false
    }
    for (const [slotKey, entry] of entries.entries()) {
      if (entryMatchesAnySession(entry)) {
        keysToDelete.add(slotKey)
      }
    }
    for (const job of queue) {
      if (job && job.slotKey && entryMatchesAnySession(job)) {
        keysToDelete.add(job.slotKey)
      }
    }
    try {
      const diskItems = await listDiskBriefings()
      for (const item of Array.isArray(diskItems) ? diskItems : []) {
        if (!item || typeof item !== 'object') continue
        const slotKey = typeof item.slotKey === 'string' && item.slotKey ? item.slotKey : ''
        if (slotKey && entryMatchesAnySession(item)) {
          keysToDelete.add(slotKey)
        }
      }
    } catch {
      /* best effort disk scan */
    }
    for (const key of keysToDelete) {
      entries.delete(key)
      queuedKeys.delete(key)
    }
    if (
      activeAbort &&
      ((activeSlotKey && keysToDelete.has(activeSlotKey)) || activeJobSessionIds.some((id) => idSet.has(id)))
    ) {
      try {
        activeAbort.abort('purged')
      } catch {
        /* ignore */
      }
    }
    if (keysToDelete.size > 0) {
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i] && keysToDelete.has(queue[i].slotKey)) queue.splice(i, 1)
      }
      await Promise.all(Array.from(keysToDelete).map((key) => Promise.resolve(deleteDiskBriefing(key)).catch(() => {})))
      bumpRevision()
    }
    return { purgedCount: keysToDelete.size }
  }

  async function idle() {
    while (activeJob || queue.length > 0) {
      if (activeJob) await activeJob
      else await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  function clear() {
    queue.length = 0
    queuedKeys.clear()
    entries.clear()
    activeSlotKey = null
    activeJobSessionIds = []
    if (activeAbort) {
      try {
        activeAbort.abort('cleared')
      } catch {
        /* Best effort. */
      }
      activeAbort = null
    }
    bumpRevision()
  }

  function dispose() {
    disposed = true
    queue.length = 0
    queuedKeys.clear()
    activeSlotKey = null
    if (activeAbort) {
      try {
        activeAbort.abort('cancelled')
      } catch {
        /* Best effort. */
      }
      activeAbort = null
    }
  }

  return {
    start,
    getState,
    requestBriefing,
    purgeSessions,
    clear,
    revision: () => revisionCounter,
    idle,
    dispose,
  }
}

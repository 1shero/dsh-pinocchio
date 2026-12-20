/**
 * Host-side Wave 1.5 v2 high-precision AI phase / chapter engine (`lib/ai-phase-service.js`).
 *
 * - Full user inputs + pre-first-tool AI reasoning (`initialReasoning`) + cached reply digests
 *   + deterministic signals (files, regex git commits, time gaps, /skills, subagent followups);
 * - Read-Only Agent session (`internal-workspace/temp`, `reasoningEffort: 'high'`, no `maxTokens`
 *   ceiling) allowing on-demand `read` of staged verbatim `raw/turn-NNN-*.md` files;
 * - Dedicated `settings.ai.phaseModel` (when empty, prefers DeepSeek Flash 4.1 / Flash before
 *   falling back to Host `catalog.default`);
 * - Hard non-splittable binding for subagent/agent/team/tool-jobs/goal trigger turns;
 * - Structured cut rationale (`cutSummary`, `confidence`, `clues`, Host-verified `inspectedTurns`);
 * - Prism Gazette-style async polling with `900s` hard ceiling (no mid-reasoning inactivity kill)
 *   and zero-destructive failure guard;
 * - Fast `llm.stream` retained only for Path C (manual boundary re-summarization).
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  CARD_SUMMARY_TIMEOUT_MS,
  extractRealLlmUsage,
  resolveSummaryModelSpec,
  streamLlmTextWithRetry,
} from './card-summary.js'
import { computeTurnAnswerHash } from './ai-turn-summary-service.js'
import { hasHostModelCatalog, readHostModelCatalog, selectSessionLocalModel } from './host-compat.js'
import { PHASE_SCHEMA_VERSION } from './ai-turn-summary-store.js'
import { internalChildDir, internalTempRunDir } from './internal-workspaces.js'
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings-schema.js'
import { SILENT_USER_MESSAGE_KINDS, createCompactionPruneTracker, isToolResultEvent } from '../src/core/ai-events.js'

export { SILENT_USER_MESSAGE_KINDS }

export const PHASE_DEFAULT_ALL_MAX_TURNS = 50
export const PHASE_DEFAULT_RECENT_TURNS = 20
export const PHASE_USER_INPUT_INLINE_MAX_CHARS = 12000
export const PHASE_INITIAL_REASONING_INLINE_MAX_CHARS = 4000
export const PHASE_MANIFEST_CHUNK_LIMIT_CHARS = 120000
export const PHASE_MANIFEST_CHUNK_TARGET_CHARS = 92000
export const PHASE_AGENT_HARD_TIMEOUT_MS = 900000
const DEFAULT_AGENT_POLL_MS = 350
const DEFAULT_AGENT_IDLE_START_MAX_TICKS = 24

/** Non-human waking triggers that strictly continue the preceding human task and cannot open a new phase. */
export const NON_SPLITTABLE_TRIGGER_KINDS = Object.freeze({
  'subagent-settled': 1,
  'agent-message': 1,
  'team-message': 1,
  'tool-jobs': 1,
  goal: 1,
})

/** External non-human triggers that may start an independent topic evaluated semantically by the Agent. */
const EVALUABLE_TRIGGER_KINDS = Object.freeze({
  schedule: 1,
  webhook: 1,
  cron: 1,
  'cordis-host-runner': 1,
})

const PHASE_TYPE_SET = Object.freeze({
  design: 'design',
  implement: 'implement',
  debug: 'debug',
  polish: 'polish',
  research: 'research',
  discuss: 'discuss',
})

const PHASE_STATUS_SET = Object.freeze({
  done: 'done',
  active: 'active',
  pivoted: 'pivoted',
})

const SHELL_TOOL_NAMES = Object.freeze({
  bash: 1,
  pwsh: 1,
  powershell: 1,
  shell: 1,
  terminal: 1,
  run_command: 1,
  exec: 1,
})

const SUBAGENT_TOOL_NAMES = Object.freeze({
  invoke_subagent: 1,
  spawn_subagent: 1,
  subagent: 1,
  task: 1,
  agent: 1,
})

const HIGHEST_EFFORT_ORDER = Object.freeze(['high', 'xhigh', 'max', 'very_high', 'medium', 'low'])

const AGENT_SEGMENT_SYSTEM_PROMPT = [
  '你是软件工程长对话的高精度语义阶段分块专家（只读 Agent 模式）。',
  '你的核心目标：以高准确度、高信赖度识别对话中真正完成并发生话题/阶段切换的边界，尽量让用户无需手动调整。',
  '',
  '【你会收到什么】',
  '- 每轮的完整用户输入（`userInput`）；',
  '- 每轮 AI 在第一次调用工具前的首段思考链（`initialReasoning`）——这往往直接揭示了当时强上下文模型对用户真实意图的准确理解；',
  '- AI 回复摘要（`replyDigest`）、新建/修改文件、git commit、时间间隔、/skill、子智能体派发与回报（`subagentFollowups`）；',
  '- 隔离目录中完整落盘的每轮原始文件（`assistantRawFile` / `userRawFile`）。',
  '',
  '【强制工作规范】',
  '1. 当你对任意轮次的语义连贯性、是否收尾、或两轮是否属同一任务有哪怕一点不确定时，**必须主动调用 `read` 工具查阅对应轮次的 `assistantRawFile`（含完整思考过程与完整回复正文）或 `userRawFile`**，核实后再做决定，禁止猜测。',
  '2. 绝不为了凑章节而强行切分持续围绕同一任务的对话；若整段未闭合轮次仍属同一话题且未被允许收尾，返回 `"phases": []`。',
  '3. **末尾开放 / 归档收尾硬规则**：当 `allowTailCapAtTurn` 为 `null` 时，严禁闭合最新一轮（`toTurn`）及其所属的末尾进行中任务；当 `allowTailCapAtTurn === toTurn`（如已归档/已结束会话或末尾手动锁定）时，**必须**将直到 `toTurn` 的收尾任务闭合为一个完整章节（即使整个区间只有一个话题，也应输出 1 个覆盖 `fromTurn..toTurn` 的章节，不要返回空数组）。',
  '4. **子智能体/任务通知硬规则**：`nonSplittableStartTurns` 中列出的轮次属于子智能体/团队/后台任务回报，必然归属前序人工任务，**严禁**作为新章节的 `startTurn`，也不得将其与前序人工轮拆开。',
  '5. 必须严格遵守 `lockedCutTurns` 中列出的人工锁定边界。',
  '6. 若提供了 `anchorPhase`（前一个已闭合章节上下文），只作为语义对照锚点，不要重复输出 `anchorPhase`，仅输出 `fromTurn..toTurn` 内新闭合的章节。',
  '7. 字数与枚举约束：`phaseType` 仅允许 `design | implement | debug | polish | research | discuss`；`status` 仅允许 `done | pivoted`；`title18 ≤ 18字`、`oneLine36 ≤ 36字`、`recap200 ≤ 200字`。',
  '8. **分块依据（rationale）必填**：每个闭合章节必须附带清晰、可核查的 `rationale`，说明为何在 `endTurn` 之后截断（`cutSummary` 一句话总述、`confidence`: `high|medium|low`、编号线索 `clues[]`，每条含 `turn` 轮次号、`kind` 如 `topic_shift|git_commit|bugfix_request|ai_reasoning|subagent_complete|file_scope_change|time_gap|skill_command` 及具体 `detail`）。',
  '9. **沙箱边界硬规则**：本次会话仅允许使用 `read` 工具读取本提示词或清单中给出的临时目录绝对路径（`session-turns.json`、`assistantRawFile`、`userRawFile`）。轮次字段 `created` / `modified` 中的项目源码路径仅供判断话题切换参考，**严禁**调用任何工具读取项目源文件、列举目录（`ls` / `glob`）或访问临时目录之外的任何路径。',
  '',
  '最终回复只输出一个合法 JSON 对象（不要任何多余说明或 Markdown 围栏）：',
  '{"phases":[{"startTurn":number,"endTurn":number,"phaseType":string,"title18":string,"status":string,"oneLine36":string,"recap200":string,"rationale":{"cutSummary":string,"confidence":"high"|"medium"|"low","clues":[{"turn":number,"kind":string,"detail":string}]}}]}',
].join('\n')

const SUMMARIZE_SYSTEM_PROMPT = [
  '你是对话阶段摘要器。根据用户手动确认好的若干阶段区间及其每轮完整用户输入、首段思考链与线索，为每个区间一次性生成 phaseType、title18（≤18字）、status（done|pivoted）、oneLine36（≤36字）与 recap200（≤200字）。',
  '若某区间提供了非空 manualTitle，请原样保留该标题，不要改写。',
  '只输出合法 JSON 对象：{"spans":[{"phaseId":string,"phaseType":string,"title18":string,"status":string,"oneLine36":string,"recap200":string}]}',
].join('\n')

function clampChars(text, maxChars) {
  const clean = String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  const chars = Array.from(clean)
  return chars.length <= maxChars ? clean : chars.slice(0, maxChars).join('')
}

function normalizePhaseType(raw) {
  const k = String(raw || '')
    .trim()
    .toLowerCase()
  return Object.hasOwn(PHASE_TYPE_SET, k) ? PHASE_TYPE_SET[k] : 'implement'
}

function normalizePhaseStatus(raw) {
  const k = String(raw || '')
    .trim()
    .toLowerCase()
  return Object.hasOwn(PHASE_STATUS_SET, k) ? PHASE_STATUS_SET[k] : 'done'
}

function normalizeRationaleObject(raw, { source = 'agent', inspectedTurns = [] } = {}) {
  const base = raw && typeof raw === 'object' ? raw : null
  const cutSummary = clampChars((base && base.cutSummary) || '', 260)
  const rawConf = String((base && base.confidence) || '')
    .trim()
    .toLowerCase()
  const confidence = rawConf === 'low' || rawConf === 'medium' || rawConf === 'high' ? rawConf : 'high'
  const clues =
    base && Array.isArray(base.clues)
      ? base.clues
          .filter((c) => c && typeof c === 'object' && String(c.detail || '').trim())
          .slice(0, 12)
          .map((c) => ({
            turn: Math.max(0, Math.floor(Number(c.turn) || 0)),
            kind:
              String(c.kind || 'topic_shift')
                .trim()
                .toLowerCase()
                .slice(0, 40) || 'topic_shift',
            detail: clampChars(c.detail, 200),
          }))
      : []
  const verifiedInspected = Array.from(
    new Set(
      (Array.isArray(inspectedTurns) ? inspectedTurns : []).map((n) => Math.floor(Number(n) || 0)).filter((n) => n > 0),
    ),
  ).sort((a, b) => a - b)

  if (source === 'manual') {
    return {
      source: 'manual',
      cutSummary: cutSummary || '由用户手动设定分割边界',
      confidence: 'high',
      clues,
      inspectedTurns: [],
    }
  }
  if (!cutSummary && clues.length === 0 && verifiedInspected.length === 0) return null
  return {
    source,
    cutSummary,
    confidence,
    clues,
    inspectedTurns: verifiedInspected,
  }
}

function parseArgsSafe(raw) {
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

function makeTimeoutSignal(ms) {
  try {
    return AbortSignal.timeout(ms)
  } catch {
    const ac = new AbortController()
    setTimeout(() => ac.abort(), ms)
    return ac.signal
  }
}

function sleepMs(ms) {
  // Never call .unref() on awaited timers (pitfalls.md #32).
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function safeCancelSession(controller, sessionId) {
  if (!controller || typeof controller.cancel !== 'function' || !sessionId) return
  try {
    await Promise.resolve().then(() => controller.cancel({ sessionId }, makeTimeoutSignal(5000)))
  } catch {
    /* ignore sync or async cancel failure */
  }
}

function padTurn(n) {
  return String(Math.max(0, Math.floor(Number(n) || 0))).padStart(3, '0')
}

function flattenCatalogModels(catalog) {
  const list = []
  const groups = catalog && Array.isArray(catalog.groups) ? catalog.groups : []
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue
    const provider = String(group.id || '')
    const models = Array.isArray(group.models) ? group.models : []
    for (const model of models) {
      if (!model || typeof model !== 'object' || !model.id) continue
      const reasoning = model.reasoning && typeof model.reasoning === 'object' ? model.reasoning : null
      const efforts =
        reasoning && Array.isArray(reasoning.efforts)
          ? reasoning.efforts
              .map((effort) => (typeof effort === 'string' ? effort : effort && effort.id ? String(effort.id) : ''))
              .filter(Boolean)
          : []
      const label =
        typeof model.name === 'string'
          ? model.name
          : model.name && typeof model.name === 'object'
            ? String(model.name.en || model.name.zh || Object.values(model.name)[0] || '')
            : ''
      list.push({ provider, model: String(model.id), label, efforts })
    }
  }
  return list
}

function pickHighEffort(efforts) {
  if (!Array.isArray(efforts) || efforts.length === 0) return 'high'
  const lowerMap = new Map(efforts.map((id) => [id.toLowerCase(), id]))
  if (lowerMap.has('high')) return lowerMap.get('high')
  for (const cand of HIGHEST_EFFORT_ORDER) {
    if (lowerMap.has(cand)) return lowerMap.get(cand)
  }
  return efforts[efforts.length - 1]
}

/**
 * Resolve `{ provider, model, label, reasoningEffort }` specifically for high-precision Phase Agent:
 * 1. Explicit `settingsAi.phaseModel` (`provider::model` or bare `model`) wins;
 * 2. Otherwise prefer DeepSeek Flash 4.1 (then any DeepSeek Flash in catalog);
 * 3. Otherwise fall back to Host `catalog.default` -> first catalog model;
 * 4. Always targets `reasoningEffort: 'high'`, falling back to the model's highest supported effort.
 */
export function resolvePhaseModelSpec(settingsAi, catalog) {
  const ai = settingsAi && typeof settingsAi === 'object' ? settingsAi : {}
  const models = flattenCatalogModels(catalog)
  const configured = typeof ai.phaseModel === 'string' ? ai.phaseModel.trim() : ''

  let matched = null
  let provider = ''
  let model = ''

  if (configured) {
    if (configured.includes('::')) {
      const [p, ...rest] = configured.split('::')
      provider = p.trim()
      model = rest.join('::').trim()
      matched = models.find((item) => item.provider === provider && item.model === model) || null
    } else {
      model = configured
      matched = models.find((item) => item.model === model) || null
      provider = matched ? matched.provider : ''
    }
  } else {
    const isDeepSeekFlash = (item) => {
      const hay = `${item.provider} ${item.model} ${item.label}`.toLowerCase()
      return hay.includes('flash') && (hay.includes('deepseek') || item.provider.toLowerCase().includes('deepseek'))
    }
    const isFlash41 = (item) => {
      const hay = `${item.model} ${item.label}`.toLowerCase()
      return hay.includes('flash') && /4[._-]?1/.test(hay)
    }
    matched =
      models.find((item) => isDeepSeekFlash(item) && isFlash41(item)) ||
      models.find((item) => isFlash41(item)) ||
      models.find((item) => isDeepSeekFlash(item)) ||
      null

    if (!matched && catalog && catalog.default && typeof catalog.default === 'object') {
      const defProvider = String(catalog.default.provider || '').trim()
      const defModel = String(catalog.default.model || catalog.default.id || '').trim()
      if (defModel) {
        matched =
          models.find((item) => item.model === defModel && (!defProvider || item.provider === defProvider)) || null
        provider = matched ? matched.provider : defProvider
        model = matched ? matched.model : defModel
      }
    }
    if (!matched && !model && models.length > 0) {
      matched = models[0]
    }
    if (matched) {
      provider = matched.provider
      model = matched.model
    }
  }

  const reasoningEffort = matched ? pickHighEffort(matched.efforts) : 'high'
  const label = (matched && matched.label) || model
  return { provider, model, label, reasoningEffort }
}

/**
 * Pure-regex git commit extraction from terminal tool events (zero subprocesses).
 */
export function extractGitCommitsFromEvents(toolEvents) {
  const list = Array.isArray(toolEvents) ? toolEvents : []
  const commits = []
  const seen = new Set()

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue
    const name = String(ev.name || ev.toolName || '')
      .trim()
      .toLowerCase()
    if (name && !SHELL_TOOL_NAMES[name]) continue
    const args = parseArgsSafe(ev.arguments ?? ev.input ?? ev.args)
    const cmd = String(args.command || args.CommandLine || args.cmd || ev.command || '')
    const out = String(ev.output || ev.stdout || ev.result || '')

    const outRe = /\[[^\]]+?\s+([0-9a-f]{7,40})\]\s+([^\r\n]+)/gi
    let m = null
    let foundFromOut = false
    while ((m = outRe.exec(out)) !== null) {
      const sha = String(m[1] || '').trim()
      const subject = String(m[2] || '').trim()
      const key = `${sha}|${subject}`
      if (sha && !seen.has(key)) {
        seen.add(key)
        commits.push({ sha, subject })
        foundFromOut = true
      }
    }

    if (!foundFromOut && /\bgit\s+commit\b/i.test(cmd)) {
      const msgMatch = /-m\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(cmd)
      const subject = String((msgMatch && (msgMatch[1] || msgMatch[2] || msgMatch[3])) || '').trim()
      if (subject && !seen.has(`|${subject}`)) {
        seen.add(`|${subject}`)
        commits.push({ sha: '', subject })
      }
    }
  }
  return commits
}

function extractBlocksText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block) continue
    if (typeof block === 'string') {
      parts.push(block)
    } else if (typeof block === 'object' && (block.type === 'text' || block.type === 'input_text' || !block.type)) {
      if (typeof block.text === 'string' && block.text) parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function recordToolFileMutation(entry, toolName, args) {
  if (SUBAGENT_TOOL_NAMES[toolName]) {
    entry.subagentDispatches = (entry.subagentDispatches || 0) + 1
  }
  const fp = String((args && (args.path || args.file_path || args.filePath)) || '').trim()
  if (!fp) return
  if (toolName === 'write' || toolName === 'write_file') {
    if (!entry.createdFiles.includes(fp)) entry.createdFiles.push(fp)
  } else if (toolName === 'edit' || toolName === 'edit_file' || toolName === 'apply_patch') {
    if (!entry.modifiedFiles.includes(fp)) entry.modifiedFiles.push(fp)
  }
}

/**
 * Reconstruct canonical seq-anchored Turn segments from raw DSH Host session events:
 * - Processes events strictly in ascending `seq` order; ignores Host `data.turn` for splitting;
 * - Skips `compaction/prune` re-emitted `tool/result` records so old turns never jump to future seqs;
 * - Ignores silent internal `user/message` kinds (`runtime-context`, `repeat-tool-reminder`, etc.)
 *   and turn-less metadata events (`delivery-accepted`, `request/header`, `session/title`, `turn/start`, etc.);
 * - Opens a new segment on each qualifying `user/message` (including mid-turn human injections &
 *   waking subagent/tool-jobs/agent/team triggers) once the current segment has visible assistant text;
 * - Absorbs text-less trigger bursts (e.g., consecutive `subagent-settled` tool-wait steps before the
 *   batch's visible summary reply) forward into one gap-free `[startSeq, endSeq]` segment;
 * - Assigns dense canonical 1-based ordinals (`1..N`) with immutable `startSeq <= seq (replySeq) <= endSeq`.
 */
export function extractTurnsFromEventRecords(records, opts = {}) {
  const includeInFlight = Boolean(opts && opts.includeInFlight)
  const rawList = Array.isArray(records) ? records : []
  const indexed = []
  for (let i = 0; i < rawList.length; i += 1) {
    const rec = rawList[i]
    if (!rec || typeof rec !== 'object') continue
    const ev = rec.event && typeof rec.event === 'object' ? rec.event : rec
    const seq = Math.max(0, Math.floor(Number(ev.seq ?? rec.seq) || 0))
    indexed.push({ rec, ev, seq, idx: i })
  }
  indexed.sort((a, b) => (a.seq > 0 && b.seq > 0 && a.seq !== b.seq ? a.seq - b.seq : a.idx - b.idx))

  const segments = []
  const toolCallsById = new Map()
  const settledToolCallIds = new Set()
  let active = null
  const pruneTracker = createCompactionPruneTracker()
  let openHostTurn = 0
  let turnStartSeq = 0
  let currentStep = 0
  let turnHasProcessEvidence = false
  const inbox = {
    pendingNextTurn: [],
    claimedNextTurn: {},
    nextTurnClaimSeq: -1,
    pendingNextStep: [],
    claimedNextStep: {},
    nextStepClaimSeq: -1,
    firstClaimedHumanNextStep: '',
  }
  const applyInboxSplice = (spliceData, spliceSeq) => {
    const target =
      spliceData && spliceData.target === 'next-turn'
        ? 'next-turn'
        : spliceData && spliceData.target === 'next-step'
          ? 'next-step'
          : ''
    if (!target) return
    const pendingKey = target === 'next-turn' ? 'pendingNextTurn' : 'pendingNextStep'
    const claimedKey = target === 'next-turn' ? 'claimedNextTurn' : 'claimedNextStep'
    const claimSeqKey = target === 'next-turn' ? 'nextTurnClaimSeq' : 'nextStepClaimSeq'
    const list = inbox[pendingKey].slice()
    const start = Math.max(0, Number(spliceData.start) || 0)
    const removedCount = Math.max(0, Number(spliceData.removedCount) || 0)
    const inserted = Array.isArray(spliceData.inserted)
      ? spliceData.inserted
          .filter((item) => item && typeof item === 'object' && item.id != null)
          .map((item) => ({
            id: String(item.id),
            sourceKind:
              item.source && typeof item.source === 'object' ? String(item.source.kind || item.source.type || '') : '',
          }))
      : []
    const removed = list.splice(start, removedCount, ...inserted)
    inbox[pendingKey] = list
    if (removedCount > 0 && spliceData.outcome !== 'canceled') {
      const claimed = {}
      let firstHuman = ''
      for (const item of removed) {
        claimed[item.id] = true
        if (!firstHuman && item.sourceKind === 'user') firstHuman = item.id
      }
      inbox[claimedKey] = claimed
      inbox[claimSeqKey] = Number(spliceSeq) > 0 ? Number(spliceSeq) : 0
      if (target === 'next-step') inbox.firstClaimedHumanNextStep = firstHuman
    } else if (inserted.length > 0 && inbox[claimedKey]) {
      for (const item of inserted) delete inbox[claimedKey][item.id]
    }
  }

  const CONSECUTIVE_USER_MERGE_MAX_GAP_MS = 10 * 60_000
  const CANCEL_END_TS_MAX_GAP_MS = 10 * 60_000
  const ABNORMAL_TURN_END_KINDS = Object.freeze({
    error: true,
    aborted: true,
    canceled: true,
    cancelled: true,
    interrupted: true,
    'max-tokens': true,
    stopped: true,
  })

  const createSegment = ({ startSeq, ts, hostTurn, triggerKind, nonSplittable, userText }) => ({
    turn: 0,
    startSeq: Math.max(0, startSeq),
    seq: Math.max(0, startSeq),
    replySeq: 0,
    endSeq: Math.max(0, startSeq),
    ts: ts > 0 ? ts : 0,
    endTs: ts > 0 ? ts : 0,
    hostTurn: hostTurn > 0 ? hostTurn : 0,
    triggerKind: triggerKind || 'human',
    nonSplittable: Boolean(nonSplittable),
    userText: String(userText || ''),
    initialReasoning: '',
    fullReasoning: '',
    sawFirstToolCall: false,
    hasVisibleText: false,
    turnEnded: false,
    fullText: '',
    title22: '',
    summary200: '',
    createdFiles: [],
    modifiedFiles: [],
    gitCommits: [],
    toolEvents: [],
    skills: [],
    subagentDispatches: 0,
  })

  const finalizeActive = () => {
    if (!active) return
    if (active.hasVisibleText || (includeInFlight && (active.userText.trim() || active.toolEvents.length > 0))) {
      active.turnEnded = true
      segments.push(active)
    }
    active = null
  }

  const ensureActive = (seq, ts, hostTurn) => {
    if (active && active.turnEnded) {
      finalizeActive()
    }
    if (!active) {
      active = createSegment({
        startSeq: seq,
        ts,
        hostTurn: hostTurn || openHostTurn,
        triggerKind: 'human',
        nonSplittable: false,
        userText: '',
      })
    }
    if (seq > 0 && (!active.startSeq || seq < active.startSeq)) active.startSeq = seq
    if (seq > active.endSeq) active.endSeq = seq
    if (!active.ts && ts > 0) active.ts = ts
    if (ts > 0 && ts > active.endTs) active.endTs = ts
    if (hostTurn > 0 && !active.hostTurn) active.hostTurn = hostTurn
    return active
  }

  for (const item of indexed) {
    const { rec, ev, seq } = item
    const evType = String(ev.type || '')
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
    const ts = Number(ev.time ?? ev.ts ?? rec.time ?? rec.ts ?? data.ts) || 0
    const explicitTurn = Math.floor(Number(ev.turn ?? data.turn ?? rec.turn) || 0)

    // Compaction events: skip pruned tool/result replays completely so old turns never inherit future seqs.
    if (pruneTracker.shouldSkip(evType, data)) continue

    if (evType === 'turn/start') {
      if (
        active &&
        (active.turnEnded || (explicitTurn > 0 && active.hostTurn > 0 && explicitTurn !== active.hostTurn))
      ) {
        finalizeActive()
      }
      if (explicitTurn > 0) {
        openHostTurn = explicitTurn
        turnStartSeq = seq
        currentStep = 0
        turnHasProcessEvidence = false
      }
      continue
    }

    if (evType === 'step/start') {
      const stepNum = Number(data.step) || 0
      currentStep = stepNum > 0 ? stepNum : currentStep + 1
      if (explicitTurn > 0) openHostTurn = explicitTurn
      continue
    }

    if (evType === 'agent/inbox/spliced') {
      applyInboxSplice(data, seq)
      continue
    }

    if (isToolResultEvent(evType, data)) {
      const msg = data.message && typeof data.message === 'object' ? data.message : null
      const callId = String(
        (msg && (msg.toolCallId || (msg.source && msg.source.callId))) || data.callId || data.toolCallId || '',
      ).trim()
      if (callId && settledToolCallIds.has(callId)) {
        continue
      }
      if (callId) settledToolCallIds.add(callId)
      if (openHostTurn > 0) turnHasProcessEvidence = true
      const output =
        (msg ? extractBlocksText(msg.content) : '') || String(data.output || data.stdout || data.text || '')
      const correlated = callId ? toolCallsById.get(callId) : null
      if (correlated) {
        correlated.output = correlated.output ? correlated.output + '\n' + output : output
      } else if (active) {
        active.toolEvents.push({
          name: String(data.name || data.toolName || 'bash').toLowerCase(),
          arguments: parseArgsSafe(data.arguments ?? data.input),
          output,
        })
      }
      if (active && seq > active.endSeq) active.endSeq = seq
      if (active && ts > 0 && ts > active.endTs) active.endTs = ts
      continue
    }

    if (evType === 'user/message') {
      const src = data.source || null
      const sourceKind = src && typeof src === 'object' ? String(src.kind || src.type || '') : String(src || '')
      if (SILENT_USER_MESSAGE_KINDS[sourceKind]) continue
      const isNonSplittable = Boolean(NON_SPLITTABLE_TRIGGER_KINDS[sourceKind])
      const isEvaluableTrigger = Boolean(EVALUABLE_TRIGGER_KINDS[sourceKind])
      const isHuman = !sourceKind || sourceKind === 'user'
      if (!isHuman && !isNonSplittable && !isEvaluableTrigger) continue

      const msgId = data.id != null ? String(data.id) : ''
      if (isHuman) {
        const claimedByStep = Boolean(msgId && inbox.claimedNextStep[msgId])
        if (!claimedByStep) turnHasProcessEvidence = false
      } else {
        // Mirror native `message.ts` & client `conversation.js`: mid-turn non-human
        // notifications (e.g. `subagent-settled` arriving inside an open Turn after
        // process evidence / `next-step`) are context injections folded inside the
        // owning Turn and MUST NOT split it into a separate canonical Turn.
        const claimedByNextTurn = Boolean(msgId && inbox.claimedNextTurn[msgId])
        const claimedByNextStep = Boolean(msgId && inbox.claimedNextStep[msgId])
        const hasInboxClaims = inbox.nextTurnClaimSeq >= 0 || inbox.nextStepClaimSeq >= 0
        const idleSteer = Boolean(
          claimedByNextStep &&
          !inbox.firstClaimedHumanNextStep &&
          currentStep <= 1 &&
          !turnHasProcessEvidence &&
          turnStartSeq > 0 &&
          inbox.nextStepClaimSeq > turnStartSeq &&
          inbox.nextTurnClaimSeq < turnStartSeq,
        )
        const isMidTurn = openHostTurn > 0 && (turnHasProcessEvidence || currentStep > 1)
        const waking = claimedByNextTurn || idleSteer || (!hasInboxClaims && !isMidTurn)
        if (!waking) {
          if (active && seq > active.endSeq) active.endSeq = seq
          if (active && ts > 0 && ts > active.endTs) active.endTs = ts
          continue
        }
        turnHasProcessEvidence = false
      }

      const text = extractBlocksText(data.content) || String(data.text || (data.message && data.message.text) || '')
      const trigKind = isHuman ? 'human' : sourceKind
      const effectiveHostTurn = explicitTurn || openHostTurn
      const canMergeIntoActive = Boolean(
        active &&
        !active.hasVisibleText &&
        !active.turnEnded &&
        !(effectiveHostTurn > 0 && active.hostTurn > 0 && effectiveHostTurn !== active.hostTurn) &&
        !(ts > 0 && active.endTs > 0 && ts - active.endTs > CONSECUTIVE_USER_MERGE_MAX_GAP_MS),
      )

      if (active && canMergeIntoActive) {
        // Keep current text-less trigger/burst open so `[startSeq, endSeq]` stays gap-free.
        if (isHuman && active.triggerKind === 'human') {
          active.userText = [active.userText, text].filter(Boolean).join('\n\n')
        } else if (isHuman) {
          active.triggerKind = 'human'
          active.nonSplittable = false
          active.userText = text || active.userText
        } else {
          active.triggerKind = trigKind
          active.nonSplittable = isNonSplittable
          active.userText = [active.userText, text].filter(Boolean).join('\n\n')
        }
        if (seq > active.endSeq) active.endSeq = seq
        if (!active.ts && ts > 0) active.ts = ts
        if (ts > 0 && ts > active.endTs) active.endTs = ts
      } else {
        finalizeActive()
        active = createSegment({
          startSeq: seq,
          ts,
          hostTurn: effectiveHostTurn,
          triggerKind: trigKind,
          nonSplittable: isNonSplittable,
          userText: text,
        })
      }
      continue
    }

    if (evType === 'tool/call') {
      if (openHostTurn > 0) turnHasProcessEvidence = true
      const entry = ensureActive(seq, ts, explicitTurn)
      entry.sawFirstToolCall = true
      const toolName = String(data.name || data.toolName || '').toLowerCase()
      const args = parseArgsSafe(data.arguments ?? data.input)
      recordToolFileMutation(entry, toolName, args)
      const callId = String(data.callId || data.toolCallId || '').trim()
      const toolEv = { name: toolName, arguments: args, output: '' }
      entry.toolEvents.push(toolEv)
      if (callId) toolCallsById.set(callId, toolEv)
      continue
    }

    if (evType === 'assistant/message' || (data.message && data.message.role === 'assistant')) {
      if (openHostTurn > 0) turnHasProcessEvidence = true
      const entry = ensureActive(seq, ts, explicitTurn)
      if (explicitTurn > 0) entry.hostTurn = explicitTurn
      const msg = data.message && typeof data.message === 'object' ? data.message : data
      const parts = Array.isArray(msg.content) ? msg.content : []
      const textChunks = []
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue
        if (part.type === 'reasoning' || part.type === 'thinking') {
          const rText = String(part.text || part.thinking || part.reasoning || '').trim()
          if (rText) {
            entry.fullReasoning = entry.fullReasoning ? entry.fullReasoning + '\n\n' + rText : rText
            if (!entry.sawFirstToolCall) {
              entry.initialReasoning = entry.initialReasoning ? entry.initialReasoning + '\n\n' + rText : rText
            }
          }
        } else if (part.type === 'text' && typeof part.text === 'string') {
          textChunks.push(part.text)
        } else if (part.type === 'tool-call' || part.type === 'tool_use') {
          entry.sawFirstToolCall = true
          const toolName = String(part.name || part.toolName || '').toLowerCase()
          const args = parseArgsSafe(part.arguments ?? part.input)
          recordToolFileMutation(entry, toolName, args)
          const callId = String(part.callId || part.id || part.toolCallId || '').trim()
          const toolEv = { name: toolName, arguments: args, output: String(part.output || '') }
          entry.toolEvents.push(toolEv)
          if (callId) toolCallsById.set(callId, toolEv)
        }
      }
      const joined = textChunks.length > 0 ? textChunks.join('\n\n') : typeof msg.text === 'string' ? msg.text : ''
      if (joined.trim()) {
        entry.fullText = (entry.fullText ? entry.fullText + '\n\n' : '') + joined
        entry.hasVisibleText = true
        if (seq > entry.replySeq) entry.replySeq = seq
      }
      continue
    }

    if (evType === 'turn/end') {
      openHostTurn = 0
      turnStartSeq = 0
      currentStep = 0
      turnHasProcessEvidence = false
      const reasonKind =
        data.reason && typeof data.reason === 'object' ? String(data.reason.kind || '').toLowerCase() : ''
      if (active) {
        if (ABNORMAL_TURN_END_KINDS[reasonKind]) {
          if (seq > active.endSeq) active.endSeq = seq
          if (ts > 0 && ts > active.endTs && (!active.endTs || ts - active.endTs <= CANCEL_END_TS_MAX_GAP_MS)) {
            active.endTs = ts
          }
        }
        active.turnEnded = true
      }
      continue
    }
    // Metadata events (`turn/start`, non-notice `turn/end`, `step/*`, `delivery-accepted`,
    // `request/header`, `session/title`, `agent/inbox/spliced`, etc.) are intentionally ignored —
    // never open synthetic turns.
  }

  // Drop trailing unanswered user/trigger prompt unless caller explicitly requests in-flight tail.
  if (active) {
    if (active.hasVisibleText) {
      segments.push(active)
    } else if (includeInFlight && (active.userText.trim() || active.toolEvents.length > 0)) {
      segments.push(active)
    }
  }

  return segments.map((entry, idx) => {
    const startSeq = entry.startSeq || entry.replySeq || entry.endSeq || 0
    const replySeq = entry.replySeq || entry.endSeq || startSeq
    const endSeq = Math.max(entry.endSeq || 0, replySeq, startSeq)
    const startTs = Number(entry.ts) || 0
    const endTs = Math.max(Number(entry.endTs) || 0, startTs)
    entry.turn = idx + 1
    entry.startSeq = startSeq
    entry.seq = replySeq
    entry.endSeq = endSeq
    entry.ts = startTs
    entry.endTs = endTs
    entry.isInFlight = !entry.hasVisibleText
    entry.answerHash = computeTurnAnswerHash(entry.fullText || '')
    entry.gitCommits = extractGitCommitsFromEvents(entry.toolEvents)
    delete entry.sawFirstToolCall
    delete entry.hasVisibleText
    delete entry.turnEnded
    delete entry.replySeq
    return entry
  })
}

/**
 * Deterministic high-density per-turn digest for the Phase Agent:
 * - Full verbatim user input (only spilling extreme >12,000-char pastes to `raw/turn-NNN-user.md`);
 * - Complete pre-first-tool `initialReasoning` (spilling only if >4,000 chars);
 * - Cached `title22 + summary200` or head+tail reply preview, plus staged `assistantRawFile`;
 * - Created/modified files, regex git commits, time gaps, `/skill`, subagent dispatches & followups.
 */
export function buildTurnPhaseDigest(turnRecord, prevTurnRecord = null, opts = {}) {
  const t = turnRecord && typeof turnRecord === 'object' ? turnRecord : {}
  const prev = prevTurnRecord && typeof prevTurnRecord === 'object' ? prevTurnRecord : null
  const turn = Math.max(1, Math.floor(Number(t.turn) || 1))
  const rawBaseDir = typeof opts.rawBaseDir === 'string' && opts.rawBaseDir ? opts.rawBaseDir : ''
  const rawRelAssistant = `raw/turn-${padTurn(turn)}-assistant.md`
  const rawRelUser = `raw/turn-${padTurn(turn)}-user.md`
  const rawAbsAssistant = rawBaseDir ? path.join(rawBaseDir, rawRelAssistant) : rawRelAssistant
  const rawAbsUser = rawBaseDir ? path.join(rawBaseDir, rawRelUser) : rawRelUser

  const rawUser = String(t.userText ?? t.userSummary ?? '')
    .replace(/\r\n?/g, '\n')
    .trim()
  let userInput = rawUser
  let userOverflow = false
  if (rawUser.length > PHASE_USER_INPUT_INLINE_MAX_CHARS) {
    userOverflow = true
    userInput =
      rawUser.slice(0, 4000) +
      `\n\n[...用户输入共 ${rawUser.length} 字，完整版已存至 ${rawAbsUser}，如需核查请调用 read 读取该绝对路径...]\n\n` +
      rawUser.slice(-2000)
  }

  const rawInitReason = String(t.initialReasoning || '')
    .replace(/\r\n?/g, '\n')
    .trim()
  let initialReasoning = rawInitReason
  if (rawInitReason.length > PHASE_INITIAL_REASONING_INLINE_MAX_CHARS) {
    initialReasoning =
      rawInitReason.slice(0, PHASE_INITIAL_REASONING_INLINE_MAX_CHARS) +
      `\n[...首段思考共 ${rawInitReason.length} 字，完整思考见 ${rawAbsAssistant}...]`
  }

  let replyDigest = ''
  if (t.title22 || t.summary200) {
    replyDigest = clampChars([t.title22, t.summary200].filter(Boolean).join(' — '), 260)
  } else {
    const raw = String(t.fullText || '')
      .replace(/\s+/g, ' ')
      .trim()
    const chars = Array.from(raw)
    if (chars.length <= 340) {
      replyDigest = raw
    } else {
      replyDigest = chars.slice(0, 200).join('') + ' … ' + chars.slice(-140).join('')
    }
  }

  const createdAll = Array.isArray(t.createdFiles) ? t.createdFiles.map(String).filter(Boolean) : []
  const modifiedAll = Array.isArray(t.modifiedFiles) ? t.modifiedFiles.map(String).filter(Boolean) : []
  const created = createdAll.slice(0, 8)
  const modified = modifiedAll.slice(0, 8)

  const commitsFromField = Array.isArray(t.gitCommits) ? t.gitCommits : []
  const commitsFromTools = Array.isArray(t.toolEvents) ? extractGitCommitsFromEvents(t.toolEvents) : []
  const gitCommits = commitsFromField.length > 0 ? commitsFromField : commitsFromTools

  const curTs = Number(t.ts) || 0
  const prevTs = Number(prev && prev.ts) || 0
  let timeGap = ''
  if (curTs > 0 && prevTs > 0 && curTs > prevTs) {
    const gapMin = Math.round((curTs - prevTs) / 60000)
    if (gapMin >= 1440) timeGap = `+${Math.round(gapMin / 1440)}d`
    else if (gapMin >= 60) timeGap = `+${Math.round(gapMin / 60)}h`
    else if (gapMin >= 5) timeGap = `+${gapMin}m`
  }

  const skillSet = new Set(Array.isArray(t.skills) ? t.skills.map(String).filter(Boolean) : [])
  const slashMatch = /^\/([a-z][a-z0-9_-]*)(?=$|\s)/i.exec(rawUser)
  if (slashMatch) skillSet.add(slashMatch[1].toLowerCase())

  const triggerKind = String(t.triggerKind || 'human')
  const nonSplittable = Boolean(t.nonSplittable || NON_SPLITTABLE_TRIGGER_KINDS[triggerKind])
  const hasAssistantRaw = Boolean(String(t.fullText || '').trim() || String(t.fullReasoning || '').trim())

  const digest = {
    turn,
    seq: Math.max(0, Math.floor(Number(t.seq) || 0)),
    triggerKind,
    nonSplittable,
    userInput,
    // Keep backwards-compatible alias for any callers reading `userIntent`.
    userIntent: clampChars(rawUser, 160),
    initialReasoning,
    replyDigest,
    replyChars: String(t.fullText || '').length,
    created,
    createdTotal: createdAll.length,
    modified,
    modifiedTotal: modifiedAll.length,
    gitCommits,
    timeGap,
    skills: Array.from(skillSet),
    subagentDispatches: Math.max(0, Math.floor(Number(t.subagentDispatches) || 0)),
  }
  if (hasAssistantRaw) {
    digest.assistantRawFile = rawBaseDir ? path.join(rawBaseDir, rawRelAssistant) : rawRelAssistant
  }
  if (userOverflow) {
    digest.userRawFile = rawBaseDir ? path.join(rawBaseDir, rawRelUser) : rawRelUser
  }
  if (Array.isArray(t.subagentFollowups) && t.subagentFollowups.length > 0) {
    digest.subagentFollowups = t.subagentFollowups
  }
  if (Number(t.boundToHumanTurn) > 0) {
    digest.boundToHumanTurn = Number(t.boundToHumanTurn)
  }
  return digest
}

/**
 * Attach non-splittable subagent/team/tool-jobs/goal turns to their preceding human turn's
 * `subagentFollowups` so the Agent sees the full dispatch->completion loop while forbidding splits.
 */
function buildDigestsWithSubagentBinding(turnsSlice, rawBaseDir = '') {
  const list = Array.isArray(turnsSlice) ? turnsSlice : []
  const digests = []
  const nonSplittableStartTurns = []
  let lastHumanDigest = null

  for (let i = 0; i < list.length; i += 1) {
    const t = list[i]
    const prev = i > 0 ? list[i - 1] : null
    const d = buildTurnPhaseDigest(t, prev, { rawBaseDir })
    if (d.nonSplittable && lastHumanDigest) {
      nonSplittableStartTurns.push(d.turn)
      d.boundToHumanTurn = lastHumanDigest.turn
      if (!Array.isArray(lastHumanDigest.subagentFollowups)) lastHumanDigest.subagentFollowups = []
      lastHumanDigest.subagentFollowups.push({
        turn: d.turn,
        triggerKind: d.triggerKind,
        noticePreview: clampChars(d.userInput, 220),
        replyDigest: d.replyDigest,
        gitCommits: d.gitCommits,
        created: d.created,
        modified: d.modified,
      })
    } else if (!d.nonSplittable) {
      lastHumanDigest = d
    }
    digests.push(d)
  }
  return { digests, nonSplittableStartTurns }
}

/**
 * Deterministic SpecGuard validating & repairing phase plans:
 * - Clamps enums & char limits (18 / 36 / 200);
 * - Enforces hard subagent non-splittable rule: never starts a phase on a non-splittable turn
 *   and always extends cuts past any immediately trailing non-splittable turns;
 * - Preserves `lockedCutTurns` manual anchors;
 * - Enforces universal open-tail rule: discards any phase closing the trailing unclosed human task
 *   (including trailing subagent followups) unless `allowTailCapAtTurn === maxTurn`;
 * - Attaches normalized `rationale` with Host-verified `inspectedTurns`.
 */
export function validateAndRepairPhasePlan({
  rawPhases = [],
  turns = [],
  lockedCutTurns = [],
  nonSplittableStartTurns = [],
  allowTailCapAtTurn = null,
  inspectedTurns = [],
  topBoundaryUncertain = false,
} = {}) {
  const turnList = Array.isArray(turns) ? turns.slice().sort((a, b) => a.turn - b.turn) : []
  if (turnList.length === 0) return { phases: [], topBoundaryUncertain: false }
  const minTurn = turnList[0].turn
  const maxTurn = turnList[turnList.length - 1].turn
  const turnByNum = new Map(turnList.map((t) => [t.turn, t]))
  const lockedSet = new Set(Array.isArray(lockedCutTurns) ? lockedCutTurns.map(Number) : [])

  const nonSplitSet = new Set(Array.isArray(nonSplittableStartTurns) ? nonSplittableStartTurns.map(Number) : [])
  for (let i = 1; i < turnList.length; i += 1) {
    const t = turnList[i]
    if (t && (t.nonSplittable || NON_SPLITTABLE_TRIGGER_KINDS[t.triggerKind])) {
      nonSplitSet.add(t.turn)
    }
  }

  // Compute trailing unclosable start: if latest turns are subagent followups bound to an earlier
  // human turn, that entire trailing human+subagent stretch stays open unless manually locked at maxTurn.
  let maxAllowedEnd = maxTurn
  if (allowTailCapAtTurn !== maxTurn) {
    let tailStartIdx = turnList.length - 1
    while (tailStartIdx > 0 && nonSplitSet.has(turnList[tailStartIdx].turn)) {
      tailStartIdx -= 1
    }
    const tailStartTurn = turnList[tailStartIdx].turn
    maxAllowedEnd = tailStartTurn - 1
  }

  const sortedLocked = Array.from(lockedSet)
    .filter((n) => Number.isFinite(n) && n >= minTurn && n <= maxAllowedEnd)
    .sort((a, b) => a - b)

  const rawNormalized = (Array.isArray(rawPhases) ? rawPhases : [])
    .filter((p) => p && typeof p === 'object')
    .map((p) => ({
      phaseId: String(p.phaseId || '').trim(),
      startTurn: Math.floor(Number(p.startTurn) || 0),
      endTurn: Math.floor(Number(p.endTurn) || 0),
      phaseType: normalizePhaseType(p.phaseType),
      title18: clampChars(p.title18, 18),
      status: normalizePhaseStatus(p.status === 'active' ? 'done' : p.status),
      oneLine36: clampChars(p.oneLine36, 36),
      recap200: clampChars(p.recap200, 200),
      titleManual: Boolean(p.titleManual),
      boundaryLocked: Boolean(p.boundaryLocked),
      rationale: p.rationale && typeof p.rationale === 'object' ? p.rationale : null,
    }))
    .sort((a, b) => a.startTurn - b.startTurn || a.endTurn - b.endTurn)

  // Split any model-proposed span that crosses a user-locked boundary so manual anchors are never violated.
  const sorted = []
  for (const item of rawNormalized) {
    const internalLocks = sortedLocked.filter((cut) => cut >= item.startTurn && cut < item.endTurn)
    if (internalLocks.length === 0) {
      sorted.push(item)
      continue
    }
    let segStart = item.startTurn
    for (const cut of internalLocks) {
      sorted.push(
        Object.assign({}, item, {
          phaseId: segStart === item.startTurn ? item.phaseId : '',
          startTurn: segStart,
          endTurn: cut,
          boundaryLocked: true,
        }),
      )
      segStart = cut + 1
    }
    if (segStart <= item.endTurn) {
      sorted.push(
        Object.assign({}, item, {
          phaseId: '',
          startTurn: segStart,
          endTurn: item.endTurn,
          titleManual: false,
        }),
      )
    }
  }

  const phases = []
  let cursor = minTurn

  for (const item of sorted) {
    if (cursor > maxAllowedEnd) break
    // Open-tail enforcement: discard any model span attempting to close maxTurn without manual cap.
    if (allowTailCapAtTurn !== maxTurn && item.endTurn >= maxTurn) {
      continue
    }
    let startT = Math.max(cursor, item.startTurn)
    let endT = Math.min(maxAllowedEnd, item.endTurn)
    if (endT < startT) continue

    // Hard subagent guard: never start a phase on a non-splittable turn, and always absorb
    // immediately following non-splittable turns into this phase unless a manual lock stops it.
    if (startT > minTurn && nonSplitSet.has(startT)) continue
    let extendedBeyondOpenTail = false
    while (!lockedSet.has(endT)) {
      const nextTurnObj = turnList.find((t) => t.turn > endT)
      if (!nextTurnObj || !nonSplitSet.has(nextTurnObj.turn)) break
      if (nextTurnObj.turn > maxAllowedEnd) {
        extendedBeyondOpenTail = true
        break
      }
      endT = nextTurnObj.turn
    }
    if (extendedBeyondOpenTail) continue

    const startObj = turnByNum.get(startT)
    const endObj = turnByNum.get(endT)
    if (!startObj || !endObj) continue

    const slice = turnList.filter((t) => t.turn >= startT && t.turn <= endT)
    const touchedFiles = new Set()
    for (const t of slice) {
      for (const f of t.createdFiles || []) touchedFiles.add(f)
      for (const f of t.modifiedFiles || []) touchedFiles.add(f)
    }

    const isLocked = item.boundaryLocked || lockedSet.has(endT)
    const phaseInspected = Array.isArray(inspectedTurns)
      ? inspectedTurns.filter((tn) => tn >= startT && tn <= endT + 1)
      : []
    const rationale = normalizeRationaleObject(item.rationale, {
      source: isLocked && !item.rationale ? 'manual' : 'agent',
      inspectedTurns: phaseInspected,
    })

    phases.push({
      phaseId: item.phaseId || `ph-${startT}-${endT}`,
      ordinal: phases.length + 1,
      startTurn: startT,
      endTurn: endT,
      startSeq: Number(startObj.startSeq || startObj.seq) || 0,
      endSeq: Number(endObj.endSeq || endObj.seq) || 0,
      startAnswerHash: String(startObj.answerHash || computeTurnAnswerHash(startObj.fullText || '')),
      endAnswerHash: String(endObj.answerHash || computeTurnAnswerHash(endObj.fullText || '')),
      phaseType: item.phaseType,
      title18: item.title18 || `阶段 #${startT}–#${endT}`,
      status: item.status,
      oneLine36: item.oneLine36 || `覆盖第 #${startT}–#${endT} 轮`,
      recap200: item.recap200 || item.oneLine36 || `第 #${startT}–#${endT} 轮阶段总结。`,
      titleManual: item.titleManual,
      boundaryLocked: isLocked,
      frozen: true,
      fileCount: touchedFiles.size,
      addedLines: 0,
      deletedLines: 0,
      rationale,
    })
    cursor = endT + 1
  }

  return {
    phases,
    topBoundaryUncertain: Boolean(topBoundaryUncertain),
  }
}

function parseStrictJsonObject(rawText) {
  const s = String(rawText || '').trim()
  if (!s) return null
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s)
  const candidate = fenced ? fenced[1].trim() : s
  try {
    const parsed = JSON.parse(candidate)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    const first = candidate.indexOf('{')
    const last = candidate.lastIndexOf('}')
    if (first >= 0 && last > first) {
      try {
        const parsed = JSON.parse(candidate.slice(first, last + 1))
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
      } catch {
        return null
      }
    }
    return null
  }
}

function extractFinalJsonAssistantText(records) {
  const list = Array.isArray(records) ? records : []
  let fallback = ''
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const rec = list[i]
    const ev = rec && rec.event && typeof rec.event === 'object' ? rec.event : rec
    if (!ev || ev.type !== 'assistant/message') continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : null
    if (!data) continue
    const msg = data.message && typeof data.message === 'object' ? data.message : data
    const text = extractBlocksText(msg.content).trim() || String(msg.text || '').trim()
    if (!text) continue
    if (!fallback) fallback = text
    const parsed = parseStrictJsonObject(text)
    if (parsed && Array.isArray(parsed.phases)) return text
  }
  return fallback
}

function normalizePendingInput(raw) {
  if (!raw) return null
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null
    const kinds = raw
      .map((item) =>
        typeof item === 'string'
          ? item.trim()
          : item && typeof item === 'object'
            ? String(item.kind || item.type || item.toolName || '').trim()
            : '',
      )
      .filter(Boolean)
    return kinds.length > 0 ? { kind: kinds[0], kinds } : { kind: 'pending', count: raw.length, raw }
  }
  if (typeof raw === 'string') return raw.trim() ? { kind: raw.trim() } : null
  if (typeof raw === 'object') {
    if (raw.pending === false) return null
    const values = Object.values(raw)
    if (values.length === 0) return null
    return values.some((v) => (Array.isArray(v) ? v.length > 0 : Boolean(v))) ? raw : null
  }
  return null
}

export function isPathInsideRunDir(runDir, targetPath, workspaceCwd = '') {
  const raw = String(targetPath || '').trim()
  if (!raw || !runDir) return false
  if (/[\x00-\x1f\x7f]/.test(raw) || /^[/\\]{2}/.test(raw) || /^file:/i.test(raw)) return false
  if (/^[a-z]:(?![\\/])/i.test(raw)) return false
  const base = path.resolve(runDir)
  const inside = (candidate) => {
    const rel = path.relative(base, candidate)
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  }
  if (path.isAbsolute(raw)) return inside(path.resolve(raw))
  // When workspaceCwd is set (agent session created via internal workspace), the Host tool
  // runner resolves relative paths against workspaceCwd — NEVER fall back to base, or relative
  // paths like `runs/phase-OTHER/session-turns.json` would bypass the runDir sandbox!
  if (workspaceCwd && typeof workspaceCwd === 'string') {
    return inside(path.resolve(workspaceCwd, raw))
  }
  return inside(path.resolve(base, raw))
}

function extractToolTargetPath(rawArgs) {
  const obj = parseArgsSafe(rawArgs)
  const cand = obj.path || obj.file_path || obj.filePath || obj.file || obj.target || ''
  if (typeof cand === 'string' && cand.trim()) return cand.trim()
  if (typeof rawArgs === 'string') {
    const m = /(?:path|file_path|filePath|file|target)\s*[:=]\s*["']([^"']+)["']/i.exec(rawArgs)
    if (m && m[1]) return m[1].trim()
  }
  return ''
}

function extractInspectedTurnsFromRecords(records) {
  const found = new Set()
  const toolCalls = []
  let lastErrorEvent = null
  for (const rec of Array.isArray(records) ? records : []) {
    const ev = rec && rec.event && typeof rec.event === 'object' ? rec.event : rec
    if (!ev || typeof ev !== 'object') continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
    if (ev.type === 'tool/call') {
      const target = extractToolTargetPath(data.arguments ?? data.input)
      toolCalls.push({ name: String(data.name || ''), target })
      const m = /turn-0*(\d+)-(?:assistant|user)\.md/i.exec(target)
      if (m && m[1]) found.add(Number(m[1]))
    } else if (ev.type === 'assistant/message') {
      const msg = data.message && typeof data.message === 'object' ? data.message : data
      const parts = Array.isArray(msg.content) ? msg.content : []
      for (const p of parts) {
        if (p && (p.type === 'tool-call' || p.type === 'tool_use')) {
          const target = extractToolTargetPath(p.arguments ?? p.input)
          toolCalls.push({ name: String(p.name || p.toolName || ''), target })
          const m = /turn-0*(\d+)-(?:assistant|user)\.md/i.exec(target)
          if (m && m[1]) found.add(Number(m[1]))
        }
      }
    } else if (ev.type === 'turn/end' && data.reason && typeof data.reason === 'object') {
      const reasonKind = String(data.reason.kind || '')
        .trim()
        .toLowerCase()
      if (reasonKind === 'error') {
        const errObj = data.reason.error && typeof data.reason.error === 'object' ? data.reason.error : null
        lastErrorEvent = {
          code: String((errObj && errObj.code) || 'agent-turn-error'),
          message: String((errObj && errObj.message) || 'Agent 会话回合异常'),
        }
      } else if (
        reasonKind === 'aborted' ||
        reasonKind === 'canceled' ||
        reasonKind === 'cancelled' ||
        reasonKind === 'interrupted' ||
        reasonKind === 'stopped' ||
        reasonKind === 'max-tokens'
      ) {
        lastErrorEvent = {
          code: `agent-turn-${reasonKind}`,
          message:
            reasonKind === 'max-tokens'
              ? 'Agent 输出达到长度上限，已保留原有章节'
              : 'Agent 分块会话被中断，已保留原有章节',
        }
      }
    }
  }
  return {
    inspectedTurns: Array.from(found).sort((a, b) => a - b),
    toolCalls,
    lastErrorEvent,
  }
}

function sumAssistantEventUsage(records) {
  let found = false
  let uncached = 0
  let cacheRead = 0
  let output = 0
  let total = 0
  let hasUncached = false
  let hasCacheRead = false
  let hasOutput = false
  let hasTotal = false
  for (const rec of Array.isArray(records) ? records : []) {
    const ev = rec && rec.event && typeof rec.event === 'object' ? rec.event : rec
    if (!ev || ev.type !== 'assistant/message') continue
    const usage = ev.data && ev.data.usage && typeof ev.data.usage === 'object' ? ev.data.usage : null
    if (!usage) continue
    const parsed = extractRealLlmUsage(usage)
    found = true
    if (parsed.uncachedInputTokens != null) {
      uncached += parsed.uncachedInputTokens
      hasUncached = true
    }
    if (parsed.cacheReadTokens != null) {
      cacheRead += parsed.cacheReadTokens
      hasCacheRead = true
    }
    if (parsed.outputTokens != null) {
      output += parsed.outputTokens
      hasOutput = true
    }
    if (parsed.totalTokens != null) {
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

async function applyReadonlyPermissionPreset({ sessionId, controller, permissionPresets, sessions }) {
  if (
    !permissionPresets ||
    typeof permissionPresets.catalog !== 'function' ||
    typeof permissionPresets.set !== 'function'
  ) {
    return { ok: false, preset: '', reason: 'presets-unavailable' }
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
    if (!chosen) return { ok: false, preset: '', reason: 'no-readonly-preset' }
    let live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : null
    if (!live && controller && typeof controller.resolveAgent === 'function') {
      await controller.resolveAgent(sessionId).catch(() => null)
      live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : null
    }
    if (!live) return { ok: false, preset: chosen.value, reason: 'live-session-missing' }
    const setRes = permissionPresets.set(live, chosen.value)
    if (setRes === false) return { ok: false, preset: chosen.value, reason: 'preset-set-rejected' }
    return { ok: true, preset: chosen.value, reason: '' }
  } catch (error) {
    return {
      ok: false,
      preset: '',
      reason: String((error && error.message) || error || 'preset-error'),
    }
  }
}

export function createAiPhaseService(deps = {}) {
  const store = deps.store
  if (!store) throw new Error('createAiPhaseService: store is required')
  const dataDir = typeof deps.dataDir === 'string' ? deps.dataDir : ''
  const getLlm = typeof deps.llm === 'function' ? deps.llm : () => deps.llm || null
  const getModelController =
    typeof deps.modelController === 'function' ? deps.modelController : () => deps.modelController || null
  const getSessionController =
    typeof deps.sessionController === 'function' ? deps.sessionController : () => deps.sessionController || null
  const getTurnSummaryService =
    typeof deps.turnSummaryService === 'function' ? deps.turnSummaryService : () => deps.turnSummaryService || null
  const getInternalWorkspaces =
    typeof deps.internalWorkspaces === 'function' ? deps.internalWorkspaces : () => deps.internalWorkspaces || null
  const getPermissionPresets =
    typeof deps.permissionPresets === 'function' ? deps.permissionPresets : () => deps.permissionPresets || null
  const requireReadonlySandbox =
    deps.requireReadonlySandbox !== undefined ? Boolean(deps.requireReadonlySandbox) : Boolean(deps.permissionPresets)
  const getSessions = typeof deps.sessions === 'function' ? deps.sessions : () => deps.sessions || null
  const getAgents = typeof deps.agents === 'function' ? deps.agents : () => deps.agents || null
  const getSessionPersistence =
    typeof deps.sessionPersistence === 'function' ? deps.sessionPersistence : () => deps.sessionPersistence || null
  const getSessionProjectionCache =
    typeof deps.sessionProjectionCache === 'function'
      ? deps.sessionProjectionCache
      : () => deps.sessionProjectionCache || null
  const loadSettings =
    typeof deps.readSettings === 'function' ? deps.readSettings : async () => sanitizeSettings(DEFAULT_SETTINGS)
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const onUsage =
    typeof deps.onUsage === 'function'
      ? deps.onUsage
      : typeof store.appendUsageLog === 'function'
        ? (entry) => store.appendUsageLog(entry).catch(() => {})
        : null
  const retryDelayMs =
    typeof deps.retryDelayMs === 'number' && Number.isFinite(deps.retryDelayMs) && deps.retryDelayMs >= 0
      ? Math.floor(deps.retryDelayMs)
      : 500
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : sleepMs
  const timeoutMs =
    typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? Math.floor(deps.timeoutMs)
      : CARD_SUMMARY_TIMEOUT_MS
  const agentPollMs =
    typeof deps.agentPollMs === 'number' && Number.isFinite(deps.agentPollMs) && deps.agentPollMs >= 5
      ? Math.floor(deps.agentPollMs)
      : DEFAULT_AGENT_POLL_MS
  const agentHardTimeoutMs =
    typeof deps.agentHardTimeoutMs === 'number' &&
    Number.isFinite(deps.agentHardTimeoutMs) &&
    deps.agentHardTimeoutMs >= 100
      ? Math.floor(deps.agentHardTimeoutMs)
      : PHASE_AGENT_HARD_TIMEOUT_MS
  const agentIdleStartMaxTicks =
    typeof deps.agentIdleStartMaxTicks === 'number' && deps.agentIdleStartMaxTicks >= 2
      ? Math.floor(deps.agentIdleStartMaxTicks)
      : DEFAULT_AGENT_IDLE_START_MAX_TICKS

  let cachedCatalog = null
  let catalogLoadedAt = 0
  let disposed = false
  const organizeJobs = new Map() // sessionId -> JobState
  const activeAgentSessionIds = new Set()
  const backfillAttemptedSids = new Set()

  function rememberBackfillAttempt(sid) {
    if (!sid) return
    if (backfillAttemptedSids.size >= 256) {
      const oldest = backfillAttemptedSids.values().next().value
      if (oldest) backfillAttemptedSids.delete(oldest)
    }
    backfillAttemptedSids.add(sid)
  }

  async function indexTurnsForScheduleForkMatch(sid, allTurns, workspaceKey = '') {
    if (!sid || !Array.isArray(allTurns) || allTurns.length === 0) return
    if (typeof store.ensureScheduleSessionTurnsIndexed !== 'function') return
    let maxSeq = 0
    const normalized = allTurns.map((t, idx) => {
      const startSeq = Math.max(0, Math.floor(Number(t.startSeq || t.seq) || 0))
      const seq = Math.max(startSeq, Math.floor(Number(t.seq || t.endSeq || startSeq) || 0))
      const endSeq = Math.max(seq, Math.floor(Number(t.endSeq || seq) || 0))
      if (endSeq > maxSeq) maxSeq = endSeq
      const startTs = Math.max(0, Math.floor(Number(t.startTs ?? t.ts) || 0))
      const endTs = Math.max(startTs, Math.floor(Number(t.endTs ?? startTs) || 0))
      const files = []
      const seen = new Set()
      for (const f of (t.createdFiles || []).concat(t.modifiedFiles || [])) {
        const s = String(f || '').trim()
        if (s && !seen.has(s)) {
          seen.add(s)
          files.push(s)
        }
      }
      return {
        seq,
        startSeq,
        endSeq,
        turn: Math.max(1, Math.floor(Number(t.turn) || idx + 1)),
        startTs,
        endTs,
        userPreview: String(t.userText ?? t.userSummary ?? ''),
        replyPreview: String(t.title22 || t.summary200 || t.fullText || ''),
        fileCount: files.length,
        files,
        isInFlight: Boolean(t.isInFlight),
      }
    })
    try {
      await store.ensureScheduleSessionTurnsIndexed({
        sessionId: sid,
        workspaceKey,
        asOfSeq: maxSeq,
        turns: normalized,
      })
    } catch (err) {
      onLog({
        event: 'phase-turn-index-error',
        sessionId: sid,
        message: String((err && err.message) || err).slice(0, 200),
      })
    }
  }

  async function readSettingsAndCatalog() {
    let settingsAi = DEFAULT_SETTINGS.ai
    try {
      const loaded = sanitizeSettings(await loadSettings())
      settingsAi = Object.assign({}, DEFAULT_SETTINGS.ai, loaded.ai)
    } catch {
      /* keep defaults */
    }
    const fresh = cachedCatalog && now() - catalogLoadedAt < 60000
    if (
      !fresh &&
      hasHostModelCatalog({ modelController: getModelController, sessionController: getSessionController })
    ) {
      try {
        cachedCatalog = await readHostModelCatalog({
          modelController: getModelController,
          sessionController: getSessionController,
        })
        catalogLoadedAt = now()
      } catch {
        /* ignore */
      }
    }
    return { settingsAi, catalog: cachedCatalog }
  }

  async function resolveFastSpec() {
    const { settingsAi, catalog } = await readSettingsAndCatalog()
    return resolveSummaryModelSpec(settingsAi, catalog)
  }

  async function resolveAgentSpec() {
    const { settingsAi, catalog } = await readSettingsAndCatalog()
    return resolvePhaseModelSpec(settingsAi, catalog)
  }

  async function callFastLlmJson({ kind, purpose, sessionId, workspaceId, systemPrompt, userText, maxTokens, signal }) {
    const llm = getLlm()
    if (!llm) return { ok: false, error: 'llm-unavailable', data: null }
    const spec = await resolveFastSpec()
    const res = await streamLlmTextWithRetry({
      llm,
      spec,
      systemPrompt,
      userText,
      maxTokens,
      purpose,
      timeoutMs,
      externalSignal: signal || null,
      maxRetries: 1,
      retryDelayMs,
      sleep,
      onUsage,
      usageMeta: { kind, sessionId, workspaceId },
      now,
    })
    if (!res || !res.ok) {
      return { ok: false, error: (res && res.errorCode) || 'llm-failed', data: null }
    }
    const data = parseStrictJsonObject(res.text)
    if (!data) return { ok: false, error: 'invalid-json', data: null }
    return { ok: true, data }
  }

  async function getPhases({ sessionId, loadedTurnAnchors = null } = {}) {
    const sid = String(sessionId || '').trim()
    if (sid && typeof store.backfillForkFamilyPhases === 'function') {
      let needsLazyIndex = false
      if (typeof store.hasScheduleSessionIndex === 'function' && !backfillAttemptedSids.has(sid)) {
        try {
          const indexed = await store.hasScheduleSessionIndex(sid)
          if (!indexed) needsLazyIndex = true
        } catch (err) {
          onLog({
            event: 'phase-fork-index-check-error',
            sessionId: sid,
            message: String((err && err.message) || err).slice(0, 200),
          })
          needsLazyIndex = false
        }
      }
      if (needsLazyIndex) {
        rememberBackfillAttempt(sid)
        try {
          const lazyLoaded = await loadAllSessionTurns(sid, makeTimeoutSignal(2500), { includeComplete: true })
          // Only write schedule_turn_index when full pagination finished cleanly — never index
          // an aborted or truncated tail with maxSeq (would hide earlier turns in Schedule!).
          if (lazyLoaded.complete && lazyLoaded.turns.length > 0) {
            await indexTurnsForScheduleForkMatch(sid, lazyLoaded.turns)
          }
        } catch (err) {
          onLog({
            event: 'phase-fork-lazy-index-error',
            sessionId: sid,
            message: String((err && err.message) || err).slice(0, 200),
          })
        }
      }
      try {
        await store.backfillForkFamilyPhases({ sessionIds: [sid] })
      } catch (err) {
        onLog({
          event: 'phase-fork-backfill-error',
          sessionId: sid,
          message: String((err && err.message) || err).slice(0, 200),
        })
      }
    }
    const res = await store.getSessionPhases({ sessionId: sid, loadedTurnAnchors })
    return {
      ok: true,
      phases: res.phases,
      rejections: res.rejections,
      inherited: res.inherited,
      staleLegacyCount: Number(res.staleLegacyCount) || 0,
      schemaVersion: Number(res.schemaVersion) || PHASE_SCHEMA_VERSION,
    }
  }

  /**
   * Deprecated auto per-turn incremental boundary detector (kept as no-op stub for RPC compatibility).
   * Wave 1.5 v2 uses manual one-click `startOrganizeHistory({ scope: 'incremental' })` in Agent mode.
   */
  async function detectBoundary() {
    return {
      ok: true,
      ended: false,
      deprecated: true,
      cutAfterTurn: null,
      cutAfterSeq: 0,
      startTurn: 0,
      reasonShort: '',
    }
  }

  /**
   * Path C: partial re-summarization for user-confirmed manual boundaries (fast `llm.stream`).
   * Strictly preserves any non-empty `manualTitle` (`titleManual = true`) and marks manual rationale.
   */
  async function summarizeSpans({ sessionId, workspaceId = '', spans = [], turns = [] } = {}) {
    const sid = String(sessionId || '').trim()
    const spanList = Array.isArray(spans) ? spans.filter((s) => s && s.startTurn && s.endTurn) : []
    const turnList = Array.isArray(turns) ? turns.slice().sort((a, b) => a.turn - b.turn) : []
    if (!sid || spanList.length === 0) return { ok: true, phases: [] }

    const turnByNum = new Map(turnList.map((t) => [t.turn, t]))
    const payloadSpans = spanList.map((sp) => {
      const slice = turnList.filter((t) => t.turn >= sp.startTurn && t.turn <= sp.endTurn)
      return {
        phaseId: String(sp.phaseId || `ph-${sp.startTurn}-${sp.endTurn}`),
        startTurn: sp.startTurn,
        endTurn: sp.endTurn,
        manualTitle: clampChars(sp.manualTitle || '', 18),
        turns: slice.map((t, idx) => buildTurnPhaseDigest(t, idx > 0 ? slice[idx - 1] : null)),
      }
    })

    const res = await callFastLlmJson({
      kind: 'phase-rename',
      purpose: 'phase-rename',
      sessionId: sid,
      workspaceId,
      systemPrompt: SUMMARIZE_SYSTEM_PROMPT,
      userText: JSON.stringify({ spans: payloadSpans }),
      maxTokens: Math.min(4096, 480 * spanList.length + 256),
    })

    const aiById = new Map()
    if (res.ok && res.data && Array.isArray(res.data.spans)) {
      for (const item of res.data.spans) {
        if (item && item.phaseId) aiById.set(String(item.phaseId), item)
      }
    }

    const built = []
    for (const sp of payloadSpans) {
      const ai = aiById.get(sp.phaseId) || {}
      const startObj = turnByNum.get(sp.startTurn) || { seq: sp.startTurn * 10, fullText: '' }
      const endObj = turnByNum.get(sp.endTurn) || { seq: sp.endTurn * 10, fullText: '' }
      const hasManual = Boolean(sp.manualTitle)
      const slice = turnList.filter((t) => t.turn >= sp.startTurn && t.turn <= sp.endTurn)
      const files = new Set()
      for (const t of slice) {
        for (const f of t.createdFiles || []) files.add(f)
        for (const f of t.modifiedFiles || []) files.add(f)
      }

      built.push({
        phaseId: sp.phaseId,
        startTurn: sp.startTurn,
        endTurn: sp.endTurn,
        startSeq: Number(startObj.startSeq || startObj.seq) || 0,
        endSeq: Number(endObj.endSeq || endObj.seq) || 0,
        startAnswerHash: String(startObj.answerHash || computeTurnAnswerHash(startObj.fullText || '')),
        endAnswerHash: String(endObj.answerHash || computeTurnAnswerHash(endObj.fullText || '')),
        phaseType: normalizePhaseType(ai.phaseType),
        title18: hasManual ? sp.manualTitle : clampChars(ai.title18, 18) || `阶段 #${sp.startTurn}–#${sp.endTurn}`,
        titleManual: hasManual,
        status: normalizePhaseStatus(ai.status === 'active' ? 'done' : ai.status),
        oneLine36: clampChars(ai.oneLine36, 36) || `完成第 #${sp.startTurn}–#${sp.endTurn} 轮推进`,
        recap200: clampChars(ai.recap200, 200) || `涵盖第 #${sp.startTurn}–#${sp.endTurn} 轮对话结论。`,
        boundaryLocked: true,
        frozen: true,
        fileCount: files.size,
        addedLines: 0,
        deletedLines: 0,
        rationale: normalizeRationaleObject(null, { source: 'manual' }),
      })
    }

    if (typeof store.replacePhaseSpans === 'function') {
      await store.replacePhaseSpans({ sessionId: sid, spans: built })
    } else {
      for (const p of built) {
        await store.replacePhasesInRange({ sessionId: sid, fromSeq: p.startSeq, toSeq: p.endSeq, phases: [p] })
      }
    }

    let syncedForkCount = 0
    if (built.length > 0 && typeof store.syncSpanPhasesToForks === 'function') {
      try {
        // Never overwrite schedule_turn_index with client-sent paginated turns (missing startTs / earlier pages).
        const syncRes = await store.syncSpanPhasesToForks({
          sessionId: sid,
          spans: built,
        })
        syncedForkCount = Number(syncRes && syncRes.syncedSessions) || 0
      } catch (err) {
        onLog({
          event: 'phase-span-fork-sync-error',
          sessionId: sid,
          message: String((err && err.message) || err).slice(0, 200),
        })
      }
    }

    return { ok: true, phases: built, syncedForkCount }
  }

  async function saveManual({ sessionId, phases = [], preserveUnloadedBeforeSeq = 0 } = {}) {
    const sid = String(sessionId || '').trim()
    const normalized = (Array.isArray(phases) ? phases : []).map((raw) => {
      if (!raw || typeof raw !== 'object') return raw
      if (raw.rationale) return raw
      return raw.boundaryLocked
        ? Object.assign({}, raw, { rationale: normalizeRationaleObject(null, { source: 'manual' }) })
        : raw
    })
    if (typeof store.saveManualPhasesAndSync === 'function') {
      const res = await store.saveManualPhasesAndSync({
        sessionId: sid,
        phases: normalized,
        preserveUnloadedBeforeSeq,
      })
      return {
        ok: true,
        phases: res.phases,
        syncedForkCount: Number(res && res.syncedForkCount) || 0,
      }
    }
    const res = await store.saveManualPhases({ sessionId: sid, phases: normalized, preserveUnloadedBeforeSeq })
    return { ok: true, phases: res.phases, syncedForkCount: 0 }
  }

  async function rejectCut({ sessionId, cutAfterSeq } = {}) {
    const res = await store.recordRejectedCut({ sessionId, cutAfterSeq })
    return { ok: true, recorded: res.recorded }
  }

  async function hydrateCachedTurnSummaries(sessionId, turns) {
    const summarySvc = getTurnSummaryService()
    if (!summarySvc || typeof summarySvc.getSummaries !== 'function' || turns.length === 0) return
    const items = turns
      .filter((t) => Number(t.seq) > 0 && t.answerHash)
      .map((t) => ({ seq: t.seq, answerHash: t.answerHash }))
    if (items.length === 0) return
    try {
      const res = await summarySvc.getSummaries({ sessionId, items })
      const map = res && res.summaries && typeof res.summaries === 'object' ? res.summaries : null
      if (!map) return
      for (const t of turns) {
        const hit = map[String(t.seq)]
        if (hit) {
          if (hit.title22 && !t.title22) t.title22 = hit.title22
          if (hit.summary200 && !t.summary200) t.summary200 = hit.summary200
        }
      }
    } catch {
      /* cache hydration is best-effort */
    }
  }

  async function loadAllSessionTurns(sessionId, signal = null, { includeComplete = false } = {}) {
    const ctrl = getSessionController()
    if (!ctrl || typeof ctrl.events !== 'function') {
      return includeComplete ? { turns: [], complete: false } : []
    }
    const evAbort = signal ? null : new AbortController()
    const effectiveSignal = signal || evAbort.signal
    const collected = []
    const seenSeqs = new Set()
    let beforeSeq = undefined
    const maxPages = 80
    let complete = true

    for (let page = 0; page < maxPages; page += 1) {
      if (effectiveSignal.aborted) {
        complete = false
        break
      }
      const req = {
        address: { kind: 'session', sessionId },
        maxMessages: 2000,
      }
      if (beforeSeq !== undefined) req.beforeSeq = beforeSeq
      const res = await ctrl.events(req, effectiveSignal)
      if (effectiveSignal.aborted) {
        complete = false
        break
      }
      const records = Array.isArray(res) ? res : Array.isArray(res && res.records) ? res.records : []
      if (records.length === 0) break
      let minSeq = Infinity
      for (const rec of records) {
        const s = Math.max(0, Math.floor(Number((rec && (rec.seq ?? (rec.event && rec.event.seq))) || 0)))
        if (s > 0 && s < minSeq) minSeq = s
        if (s > 0 && seenSeqs.has(s)) continue
        if (s > 0) seenSeqs.add(s)
        collected.push(rec)
      }
      const hasMore = Boolean(res && !Array.isArray(res) && res.hasMore)
      if (!hasMore || !Number.isFinite(minSeq) || minSeq <= 1 || (beforeSeq !== undefined && minSeq >= beforeSeq)) {
        break
      }
      if (page === maxPages - 1) {
        complete = false
      }
      beforeSeq = minSeq
    }

    collected.sort((a, b) => {
      const sa = Number((a && (a.seq ?? (a.event && a.event.seq))) || 0)
      const sb = Number((b && (b.seq ?? (b.event && b.event.seq))) || 0)
      return sa - sb
    })
    const turns = extractTurnsFromEventRecords(collected)
    return includeComplete ? { turns, complete } : turns
  }

  /**
   * Stage isolated `session-turns.json` and per-turn verbatim `raw/turn-NNN-*.md` files
   * inside `runDir` so the Read-Only Agent can inspect any full user input, full reasoning,
   * or full AI reply on demand via its native `read` tool.
   */
  async function stagePhaseRunFiles(runDir, turnsSlice, manifestObj) {
    const rawDir = path.join(runDir, 'raw')
    await fsp.mkdir(rawDir, { recursive: true })
    const manifestPath = path.join(runDir, 'session-turns.json')
    const manifestJson = JSON.stringify(manifestObj, null, 2)
    await fsp.writeFile(manifestPath, manifestJson, 'utf8')

    for (const t of turnsSlice) {
      const tag = padTurn(t.turn)
      const fullText = String(t.fullText || '').trim()
      const fullReasoning = String(t.fullReasoning || '').trim()
      if (fullText || fullReasoning) {
        const sections = [`# Turn #${t.turn}（${t.triggerKind || 'human'}）`]
        if (fullReasoning) sections.push(`## 思考过程\n\n${fullReasoning}`)
        if (fullText) sections.push(`## 回复正文\n\n${fullText}`)
        await fsp.writeFile(path.join(rawDir, `turn-${tag}-assistant.md`), sections.join('\n\n'), 'utf8')
      }
      const rawUser = String(t.userText || '').trim()
      if (rawUser.length > PHASE_USER_INPUT_INLINE_MAX_CHARS) {
        await fsp.writeFile(
          path.join(rawDir, `turn-${tag}-user.md`),
          `# Turn #${t.turn} 完整用户输入\n\n${rawUser}`,
          'utf8',
        )
      }
    }
    return { manifestPath, manifestJson }
  }

  /**
   * Execute one Read-Only Agent session (`internal-workspace/temp`, `reasoningEffort: 'high'`,
   * no `maxTokens` cap) with Gazette-style activity-watchdog anti-false-timeout & real usage logging.
   */
  async function runReadonlyPhaseAgent({
    sessionId,
    workspaceId = '',
    turnsSlice,
    anchorPhase = null,
    lockedCuts = [],
    preservedManualTitles = [],
    allowTailCapAtTurn = null,
    job,
  }) {
    const controller = getSessionController()
    if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      return { ok: false, errorCode: 'session-controller-unavailable', error: '只读 Agent 会话通道不可用' }
    }

    const runId = `phase-${crypto.randomUUID().slice(0, 8)}`
    const runDir = dataDir ? internalTempRunDir(dataDir, runId) : path.join(os.tmpdir(), `dsh-phase-${runId}`)
    const tempWorkspaceDir = dataDir ? internalChildDir(dataDir, 'temp') : ''
    const iw = getInternalWorkspaces()
    const startTs = now()
    if (!job.startedAt) job.startedAt = startTs
    let spec = null
    let nonSplittableStartTurns = []
    let agentSid = ''
    let rawUsage = null
    let outputText = ''
    let inspectedTurns = []
    let errorCode = ''
    let errorMessage = ''

    try {
      await fsp.mkdir(runDir, { recursive: true })

      const builtDigests = buildDigestsWithSubagentBinding(turnsSlice, runDir)
      const digests = builtDigests.digests
      nonSplittableStartTurns = builtDigests.nonSplittableStartTurns
      const sliceStart = turnsSlice[0].turn
      const sliceEnd = turnsSlice[turnsSlice.length - 1].turn
      const sliceManualTitles = Array.isArray(preservedManualTitles)
        ? preservedManualTitles.filter((m) => m && m.endTurn >= sliceStart && m.startTurn <= sliceEnd)
        : []
      const manifestObj = {
        fromTurn: sliceStart,
        toTurn: sliceEnd,
        anchorPhase: anchorPhase
          ? {
              startTurn: anchorPhase.startTurn,
              endTurn: anchorPhase.endTurn,
              phaseType: anchorPhase.phaseType,
              title18: anchorPhase.title18,
              recap200: anchorPhase.recap200,
            }
          : null,
        lockedCutTurns: lockedCuts.filter((c) => c >= sliceStart && c <= sliceEnd),
        ...(sliceManualTitles.length > 0 ? { preservedManualTitles: sliceManualTitles } : {}),
        nonSplittableStartTurns,
        allowTailCapAtTurn,
        turns: digests,
      }

      const { manifestPath, manifestJson } = await stagePhaseRunFiles(runDir, turnsSlice, manifestObj)
      spec = await resolveAgentSpec()
      job.modelLabel = (spec && (spec.label || spec.model)) || ''

      let internalWorkspaceId = null
      if (iw && typeof iw.ensureWorkspace === 'function') {
        const ws = await iw.ensureWorkspace('temp').catch(() => null)
        if (ws && ws.workspaceId) internalWorkspaceId = ws.workspaceId
      }

      if (job.cancelled || disposed) {
        return { ok: false, errorCode: 'cancelled', error: '用户已停止分块任务' }
      }

      job.stage = 'agent-init'
      job.stageLabel = '正在创建高精度只读分析会话…'
      const createReq = internalWorkspaceId ? { workspaceId: internalWorkspaceId } : { cwd: runDir }
      const created = await controller.create(createReq, makeTimeoutSignal(15000))
      agentSid = created && created.sessionId ? String(created.sessionId) : ''
      if (!agentSid) {
        return { ok: false, errorCode: 'session-create-failed', error: '创建章节分块 Agent 会话失败' }
      }
      activeAgentSessionIds.add(agentSid)
      job.agentSessionId = agentSid

      if (iw && typeof iw.attachSessionTo === 'function') {
        await iw.attachSessionTo('temp', agentSid).catch(() => {})
      }

      if (spec && spec.provider && spec.model) {
        try {
          await selectSessionLocalModel({
            sessionId: agentSid,
            provider: spec.provider,
            model: spec.model,
            reasoningEffort: spec.reasoningEffort || '',
            agents: getAgents,
            sessionController: controller,
            llm: getLlm,
            signal: makeTimeoutSignal(10000),
          })
        } catch (err) {
          onLog({
            event: 'phase-agent-select-model-warn',
            sessionId,
            agentSid,
            message: String((err && err.message) || err).slice(0, 160),
          })
        }
      }

      const presetRes = await applyReadonlyPermissionPreset({
        sessionId: agentSid,
        controller,
        permissionPresets: getPermissionPresets(),
        sessions: getSessions(),
      })
      if (requireReadonlySandbox && (!presetRes || !presetRes.ok)) {
        await safeCancelSession(controller, agentSid)
        const reason = (presetRes && presetRes.reason) || 'readonly-preset-failed'
        onLog({ event: 'phase-agent-readonly-preset-failed', sessionId, agentSid, reason })
        return {
          ok: false,
          errorCode: 'readonly-preset-failed',
          error: '无法启用只读权限预设，已中止章节分块 Agent 以防越权访问',
        }
      }

      if (job.cancelled || disposed) {
        return { ok: false, errorCode: 'cancelled', error: '用户已停止分块任务' }
      }

      const inlineManifest = manifestJson.length <= 60000
      const userPrompt = inlineManifest
        ? [
            `下面是本次需要分析的会话索引（同步落盘在 ${manifestPath}；若对任意轮次有不确定处，请使用 read 工具查阅对应轮次的 assistantRawFile / userRawFile）：`,
            '',
            manifestJson,
          ].join('\n')
        : [
            `本次会话主索引已写入只读文件：${manifestPath}（共 ${turnsSlice.length} 轮，第 #${manifestObj.fromTurn}–#${manifestObj.toTurn} 轮）。`,
            '请先用 read 工具阅读该索引文件，并在对任意边界有疑问时进一步 read 对应轮次的 assistantRawFile / userRawFile，最后严格按要求的 JSON 结构输出分块结果。',
          ].join('\n')

      const fullPrompt = `${AGENT_SEGMENT_SYSTEM_PROMPT}\n\n${userPrompt}`
      job.stage = 'thinking'
      job.stageLabel = 'Agent 深度思考分块中…'

      await controller.prompt(
        {
          sessionId: agentSid,
          requestId: `phase-req-${runId}`,
          mode: 'queue',
          content: [{ type: 'text', text: fullPrompt }],
        },
        makeTimeoutSignal(20000),
      )

      const readAgentEvents = async (maxMessages = 120) => {
        if (typeof controller.events !== 'function') return null
        try {
          return await controller.events(
            { address: { kind: 'session', sessionId: agentSid }, maxMessages },
            makeTimeoutSignal(15000),
          )
        } catch {
          return null
        }
      }

      // Gazette-style anti-false-timeout poll loop:
      // While Host reports `st.running === true`, the LLM stream (incl. long high-effort reasoning)
      // is live and owned by Host stream timeouts, so NEVER kill it with a premature inactivity timer!
      // Only enforce the generous overall hard safety ceiling (`agentHardTimeoutMs`, default 15 min)
      // and stuck-idle guard when `!running && !sawRunning`.
      const hardDeadline = now() + agentHardTimeoutMs
      let pollCount = 0
      let sawRunning = false
      let settled = false
      let idleTicks = 0
      let consecutiveStateErrors = 0
      let probedPage = null

      while (now() < hardDeadline) {
        if (job.cancelled || disposed) {
          await safeCancelSession(controller, agentSid)
          errorCode = 'cancelled'
          errorMessage = '用户已停止分块任务'
          break
        }

        let st = null
        let stateFailed = false
        if (typeof controller.state === 'function') {
          pollCount += 1
          try {
            st = await Promise.resolve().then(() => controller.state({ sessionId: agentSid }, makeTimeoutSignal(8000)))
            consecutiveStateErrors = 0
          } catch {
            stateFailed = true
            consecutiveStateErrors += 1
          }
        } else {
          settled = true
          break
        }

        if (stateFailed) {
          if (consecutiveStateErrors >= 6) {
            await safeCancelSession(controller, agentSid)
            errorCode = 'state-poll-failed'
            errorMessage = '轮询 Agent 状态连续失败，已保留原有章节'
            break
          }
          await sleep(agentPollMs)
          continue
        }

        const pendingInput = normalizePendingInput(st && st.pendingInput)
        if (pendingInput) {
          await safeCancelSession(controller, agentSid)
          errorCode = 'pending-approval'
          errorMessage = '只读分块会话触发了工具审批，已自动中止并保留原有章节'
          break
        }

        const running = Boolean(
          st && (st.running === true || st.busy === true || st.status === 'running' || st.status === 'busy'),
        )
        if (running) {
          sawRunning = true
          idleTicks = 0
          if (pollCount === 1 || pollCount % 2 === 0) {
            const peek = await readAgentEvents(80)
            const peekRecs = Array.isArray(peek)
              ? peek
              : Array.isArray(peek && peek.records)
                ? peek.records
                : Array.isArray(peek && peek.events)
                  ? peek.events
                  : []
            const peekInfo = extractInspectedTurnsFromRecords(peekRecs)
            const badToolCall = peekInfo.toolCalls.find(
              (tc) => tc.target && !isPathInsideRunDir(runDir, tc.target, tempWorkspaceDir),
            )
            if (badToolCall) {
              onLog({
                event: 'phase-agent-sandbox-escape',
                sessionId,
                agentSid,
                toolName: badToolCall.name,
                target: String(badToolCall.target || '').slice(0, 260),
                runDir,
              })
              await safeCancelSession(controller, agentSid)
              errorCode = 'sandbox-escape'
              errorMessage = '只读分块会话尝试访问临时目录外路径，已自动中止并保留原有章节'
              break
            }
            if (peekInfo.inspectedTurns.length > 0) {
              job.inspectedTurns = peekInfo.inspectedTurns
              const latestT = peekInfo.inspectedTurns[peekInfo.inspectedTurns.length - 1]
              job.stage = 'inspecting'
              job.stageLabel = `Agent 正在复核第 #${latestT} 轮原文…`
            } else {
              job.stage = 'thinking'
              job.stageLabel = 'Agent 深度思考分块中…'
            }
          }
        } else {
          idleTicks += 1
          if (sawRunning) {
            settled = true
            break
          }
          if (idleTicks >= 2) {
            const candidate = await readAgentEvents(80)
            const candRecs = Array.isArray(candidate)
              ? candidate
              : Array.isArray(candidate && candidate.records)
                ? candidate.records
                : Array.isArray(candidate && candidate.events)
                  ? candidate.events
                  : []
            const candText = extractFinalJsonAssistantText(candRecs)
            const candInfo = extractInspectedTurnsFromRecords(candRecs)
            if (candText || candInfo.lastErrorEvent) {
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
      }

      if (!errorCode && !settled) {
        await safeCancelSession(controller, agentSid)
        errorCode = 'timeout'
        errorMessage = 'Agent 分块达到总时间上限（15 分钟），已保留原有章节未改动'
      } else if (!errorCode) {
        const persistence = getSessionPersistence()
        if (persistence && typeof persistence.flush === 'function') {
          await Promise.resolve()
            .then(() => persistence.flush())
            .catch(() => {})
        }
        let evRes = await readAgentEvents(160)
        if (!evRes && probedPage) evRes = probedPage
        let records = Array.isArray(evRes)
          ? evRes
          : Array.isArray(evRes && evRes.records)
            ? evRes.records
            : Array.isArray(evRes && evRes.events)
              ? evRes.events
              : []
        let finalReplyText = extractFinalJsonAssistantText(records)
        if (!finalReplyText && (sawRunning || records.length === 0)) {
          for (let retry = 0; retry < 2 && !finalReplyText; retry += 1) {
            await sleep(agentPollMs)
            const retryRes = await readAgentEvents(160)
            if (retryRes) {
              records = Array.isArray(retryRes)
                ? retryRes
                : Array.isArray(retryRes.records)
                  ? retryRes.records
                  : Array.isArray(retryRes.events)
                    ? retryRes.events
                    : []
              finalReplyText = extractFinalJsonAssistantText(records)
            }
          }
        }

        const inspected = extractInspectedTurnsFromRecords(records)
        inspectedTurns = inspected.inspectedTurns
        outputText = finalReplyText || ''

        if (typeof controller.projections === 'function') {
          const proj = await Promise.resolve()
            .then(() => controller.projections({ sessionId: agentSid }, makeTimeoutSignal(8000)))
            .catch(() => null)
          if (proj && proj.values && proj.values.tokenUsage) rawUsage = proj.values.tokenUsage
        }
        if (!rawUsage) {
          const projCache = getSessionProjectionCache()
          if (projCache && typeof projCache.get === 'function') {
            const cached = await Promise.resolve(projCache.get(agentSid)).catch(() => null)
            const tu = cached && cached.values ? cached.values.tokenUsage : cached && cached.tokenUsage
            if (tu) rawUsage = tu
          }
        }
        if (!rawUsage) rawUsage = sumAssistantEventUsage(records)

        if (!outputText) {
          errorCode = (inspected.lastErrorEvent && inspected.lastErrorEvent.code) || 'empty-output'
          errorMessage =
            (inspected.lastErrorEvent && inspected.lastErrorEvent.message) || 'Agent 未输出分块结果，已保留原有章节'
        }
      }
    } catch (error) {
      errorCode = job.cancelled || disposed ? 'cancelled' : String((error && error.code) || 'agent-error')
      errorMessage =
        errorCode === 'cancelled'
          ? '用户已停止分块任务'
          : String((error && error.message) || error || 'Agent 分块执行异常')
    } finally {
      if (agentSid) {
        activeAgentSessionIds.delete(agentSid)
        if (job.agentSessionId === agentSid) job.agentSessionId = ''
        if (iw && typeof iw.archiveAndTrimSessions === 'function') {
          await iw
            .archiveAndTrimSessions('temp', agentSid, {
              keepArchived: 3,
              reason: 'phase-agent',
              runDirs: [],
              activeSessionIds: Array.from(activeAgentSessionIds),
            })
            .catch(() => {})
        } else if (iw && typeof iw.disposeDisposableSession === 'function') {
          await iw.disposeDisposableSession(agentSid, { reason: 'phase-agent', runDirs: [] }).catch(() => {})
        } else {
          const persistence = getSessionPersistence()
          if (persistence && typeof persistence.delete === 'function') {
            await persistence.delete(agentSid).catch(() => {})
          }
        }
      }
      // Immediately scrub temporary staged transcript files from disk.
      await fsp.rm(runDir, { recursive: true, force: true }).catch(() => {})
    }

    const usage = extractRealLlmUsage(rawUsage)
    if (onUsage) {
      onUsage({
        kind: 'phase-segment',
        purpose: 'phase-agent',
        sessionId,
        workspaceId,
        provider: (spec && spec.provider) || '',
        model: (spec && spec.model) || '',
        uncachedInputTokens: usage.uncachedInputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        durationMs: Math.max(0, now() - startTs),
        status: errorCode ? 'error' : 'ok',
        errorCode: errorCode || '',
      })
    }

    if (errorCode) {
      return { ok: false, errorCode, error: errorMessage || errorCode, inspectedTurns }
    }
    const parsed = parseStrictJsonObject(outputText)
    if (!parsed || !Array.isArray(parsed.phases)) {
      return {
        ok: false,
        errorCode: 'invalid-json',
        error: 'Agent 返回的分块 JSON 格式异常，已保留原有章节未改动',
        inspectedTurns,
      }
    }
    const plan = validateAndRepairPhasePlan({
      rawPhases: parsed.phases,
      turns: turnsSlice,
      lockedCutTurns: lockedCuts,
      nonSplittableStartTurns,
      allowTailCapAtTurn,
      inspectedTurns,
      topBoundaryUncertain: Boolean(parsed.topBoundaryUncertain),
    })
    return { ok: true, plan, inspectedTurns }
  }

  /**
   * Split an extreme-length session (>120K serialized manifest chars) into clean chunks
   * aligned strictly on human turn boundaries so subagent turns are never severed.
   */
  function splitExtremeTurnsIntoChunks(turnsSlice) {
    const sample = buildDigestsWithSubagentBinding(turnsSlice).digests
    const totalLen = JSON.stringify(sample).length
    if (totalLen <= PHASE_MANIFEST_CHUNK_LIMIT_CHARS || turnsSlice.length <= 8) {
      return [turnsSlice]
    }
    const chunks = []
    let cur = []
    let curLen = 0
    for (let i = 0; i < turnsSlice.length; i += 1) {
      const t = turnsSlice[i]
      const est = JSON.stringify(sample[i]).length + 8
      const isNonSplit = Boolean(t.nonSplittable || NON_SPLITTABLE_TRIGGER_KINDS[t.triggerKind])
      if (cur.length >= 6 && curLen + est > PHASE_MANIFEST_CHUNK_TARGET_CHARS && !isNonSplit) {
        chunks.push(cur)
        cur = []
        curLen = 0
      }
      cur.push(t)
      curLen += est
    }
    if (cur.length > 0) chunks.push(cur)
    return chunks
  }

  function snapshotJob(job) {
    if (!job) return null
    return {
      sessionId: job.sessionId,
      status: job.status,
      stage: job.stage,
      stageLabel: job.stageLabel || '',
      scope: job.scope,
      includePhases: job.includePhases,
      fromTurn: job.fromTurn,
      toTurn: job.toTurn,
      done: job.done,
      total: job.total,
      inspectedTurns: Array.isArray(job.inspectedTurns) ? job.inspectedTurns.slice() : [],
      phaseCount: job.phaseCount,
      addedCount: job.addedCount,
      syncedForkCount: Number(job.syncedForkCount) || 0,
      startedAt: Number(job.startedAt) || 0,
      modelLabel: job.modelLabel || '',
      message: job.message || '',
      error: job.error || '',
    }
  }

  /**
   * High-precision Agent Phase Organizer & One-Click Incremental Detector:
   * - `scope: 'incremental'`: anchors on last closed phase, segments only the open tail (non-drifting);
   * - `scope: 'auto'`: defaults to `'incremental'` if phases exist, else `'all'` (<=50 turns) or `'recent'` (20);
   * - `scope: 'all' | 'recent' | 'range'`: segments target span preserving manual locks;
   * - Decoupled from single-turn compression (reuses cached SQLite summaries, never forces Stage 1);
   * - Zero-destructive failure guard: never clears existing SQLite phases on timeout/cancel/parse error.
   */
  async function startOrganizeHistory({
    sessionId,
    workspaceId = '',
    scope = 'auto',
    recentCount = PHASE_DEFAULT_RECENT_TURNS,
    fromTurn = 1,
    preserveManualLocks = true,
    includePhases = true,
    allowTailCap = false,
  } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) return { ok: false, error: 'missing-session-id' }

    const prev = organizeJobs.get(sid)
    if (prev && prev.status === 'running') {
      return { ok: true, job: snapshotJob(prev) }
    }

    const controller = new AbortController()
    const job = {
      sessionId: sid,
      status: 'running',
      stage: 'loading',
      stageLabel: '正在准备对话线索…',
      scope,
      includePhases: includePhases !== false,
      fromTurn: 1,
      toTurn: 0,
      done: 0,
      total: 1,
      inspectedTurns: [],
      phaseCount: 0,
      addedCount: 0,
      syncedForkCount: 0,
      startedAt: now(),
      modelLabel: '',
      message: '',
      cancelled: false,
      agentSessionId: '',
      controller,
      error: '',
    }
    organizeJobs.set(sid, job)
    if (organizeJobs.size > 64) {
      for (const [oldSid, oldJob] of organizeJobs.entries()) {
        if (organizeJobs.size <= 64) break
        if (oldSid !== sid && oldJob && oldJob.status !== 'running') {
          organizeJobs.delete(oldSid)
        }
      }
    }

    ;(async () => {
      try {
        if (!job.includePhases) {
          job.status = 'done'
          job.stage = 'done'
          job.message = '章节分块开关已关闭'
          return
        }

        const loadedTurns = await loadAllSessionTurns(sid, controller.signal, { includeComplete: true })
        const allTurns = loadedTurns.turns
        if (disposed || job.cancelled) {
          job.status = 'cancelled'
          return
        }
        const totalTurns = allTurns.length
        if (totalTurns === 0) {
          job.status = 'done'
          job.stage = 'done'
          job.message = '当前会话暂无可分析轮次'
          return
        }

        await hydrateCachedTurnSummaries(sid, allTurns)
        if (loadedTurns.complete) {
          await indexTurnsForScheduleForkMatch(sid, allTurns)
        }
        if (disposed || job.cancelled) {
          job.status = 'cancelled'
          return
        }

        const existing = await store.getSessionPhases({ sessionId: sid })
        const existingPhases = Array.isArray(existing && existing.phases) ? existing.phases : []
        const lastClosedPhase = existingPhases.length > 0 ? existingPhases[existingPhases.length - 1] : null

        const hintedTurn = Math.max(0, Math.floor(Number(fromTurn) || 0))
        const effectiveScope =
          scope === 'full-unorganized'
            ? lastClosedPhase && hintedTurn > lastClosedPhase.endTurn
              ? 'incremental'
              : 'all'
            : scope === 'auto'
              ? lastClosedPhase
                ? 'incremental'
                : totalTurns <= PHASE_DEFAULT_ALL_MAX_TURNS
                  ? 'all'
                  : 'recent'
              : scope
        job.scope = effectiveScope

        const firstTurn = allTurns[0].turn
        const toT = allTurns[totalTurns - 1].turn
        let curFrom = firstTurn
        let anchorPhase = null

        if (effectiveScope === 'incremental') {
          if (lastClosedPhase) {
            curFrom = lastClosedPhase.endTurn + 1
            anchorPhase = lastClosedPhase
          } else {
            curFrom = firstTurn
          }
        } else if (effectiveScope === 'all') {
          curFrom = firstTurn
        } else if (effectiveScope === 'recent') {
          curFrom = Math.max(firstTurn, toT - Math.max(1, Number(recentCount) || PHASE_DEFAULT_RECENT_TURNS) + 1)
        } else {
          curFrom = Math.max(firstTurn, Math.min(toT, Math.floor(Number(fromTurn) || firstTurn)))
        }

        const rangeTurns = allTurns.filter((t) => t.turn >= curFrom && t.turn <= toT)
        job.fromTurn = rangeTurns.length > 0 ? rangeTurns[0].turn : curFrom
        job.toTurn = toT

        const humanCount = rangeTurns.filter((t) => !t.nonSplittable).length
        const explicitLockedEndTurns = new Set(
          preserveManualLocks ? existingPhases.filter((p) => p && p.boundaryLocked).map((p) => p.endTurn) : [],
        )
        const preservedManualPhases = preserveManualLocks
          ? existingPhases.filter(
              (p) => p && p.titleManual && String(p.title18 || '').trim() && p.endTurn >= curFrom && p.startTurn <= toT,
            )
          : []
        const lockedCutSet = new Set(explicitLockedEndTurns)
        for (const mp of preservedManualPhases) {
          if (mp.endTurn >= curFrom && mp.endTurn <= toT) lockedCutSet.add(mp.endTurn)
          if (mp.startTurn > curFrom && mp.startTurn - 1 <= toT) lockedCutSet.add(mp.startTurn - 1)
        }
        const lockedCuts = Array.from(lockedCutSet).sort((a, b) => a - b)
        const preservedManualTitles = preservedManualPhases.map((p) => ({
          startTurn: p.startTurn,
          endTurn: p.endTurn,
          title18: p.title18,
        }))
        const allowTailCapAtTurn = allowTailCap === true || lockedCuts.includes(toT) ? toT : null

        if (
          rangeTurns.length < 1 ||
          (rangeTurns.length < 2 && allowTailCapAtTurn !== toT) ||
          (humanCount < 2 && allowTailCapAtTurn !== toT)
        ) {
          job.status = 'done'
          job.stage = 'done'
          job.done = 1
          job.phaseCount = existingPhases.length
          job.addedCount = 0
          job.message = '当前未闭合轮次仍属同一话题，暂未切分'
          return
        }

        // Run Agent (single session for normal histories, overlap-chained only if >120K manifest chars).
        const chunks = splitExtremeTurnsIntoChunks(rangeTurns)
        job.total = chunks.length
        job.done = 0

        const accumulatedPhases = []
        let carryTurns = []
        let rollingAnchor = anchorPhase

        for (let ci = 0; ci < chunks.length; ci += 1) {
          if (disposed || job.cancelled) {
            job.status = 'cancelled'
            return
          }
          const isLastChunk = ci === chunks.length - 1
          const slice = carryTurns.concat(chunks[ci])
          if (chunks.length > 1) {
            job.stageLabel = `正在分段高精度分析（第 ${ci + 1}/${chunks.length} 段）…`
          }
          const agentRes = await runReadonlyPhaseAgent({
            sessionId: sid,
            workspaceId,
            turnsSlice: slice,
            anchorPhase: rollingAnchor,
            lockedCuts,
            preservedManualTitles,
            allowTailCapAtTurn: isLastChunk ? allowTailCapAtTurn : null,
            job,
          })
          if (!agentRes.ok) {
            // ZERO-DESTRUCTIVE FAILURE GUARD: never touch SQLite on cancel/timeout/error/bad JSON!
            if (agentRes.errorCode === 'cancelled' || job.cancelled || disposed) {
              job.status = 'cancelled'
              job.error = ''
            } else {
              job.status = 'error'
              job.error = agentRes.error || agentRes.errorCode || 'Agent 分块失败'
            }
            return
          }

          const newPhases = agentRes.plan.phases || []
          accumulatedPhases.push(...newPhases)
          job.done = ci + 1
          if (newPhases.length > 0) {
            const lastEnd = newPhases[newPhases.length - 1].endTurn
            rollingAnchor = newPhases[newPhases.length - 1]
            carryTurns = slice.filter((t) => t.turn > lastEnd)
          } else {
            // Keep at most the last 8 turns as overlap anchor if a huge chunk had zero cuts.
            carryTurns = slice.slice(-8)
          }
        }

        if (disposed || job.cancelled) {
          job.status = 'cancelled'
          return
        }

        const reconciledPhases =
          preserveManualLocks && preservedManualPhases.length > 0
            ? (() => {
                const emittedManualIds = new Set()
                const reconciled = []
                for (const ph of accumulatedPhases) {
                  const exactMatch = preservedManualPhases.find(
                    (mp) =>
                      (mp.startSeq > 0 && ph.startSeq === mp.startSeq && ph.endSeq === mp.endSeq) ||
                      (ph.startTurn === mp.startTurn && ph.endTurn === mp.endTurn),
                  )
                  if (exactMatch) {
                    emittedManualIds.add(exactMatch.phaseId)
                    reconciled.push(
                      Object.assign({}, ph, {
                        title18: exactMatch.title18,
                        titleManual: true,
                        boundaryLocked: explicitLockedEndTurns.has(ph.endTurn),
                      }),
                    )
                    continue
                  }
                  const enclosingManual = preservedManualPhases.find(
                    (mp) =>
                      (mp.startSeq > 0 && ph.startSeq >= mp.startSeq && ph.endSeq <= mp.endSeq) ||
                      (ph.startTurn >= mp.startTurn && ph.endTurn <= mp.endTurn),
                  )
                  if (enclosingManual) {
                    if (!emittedManualIds.has(enclosingManual.phaseId)) {
                      emittedManualIds.add(enclosingManual.phaseId)
                      reconciled.push(
                        Object.assign({}, enclosingManual, {
                          titleManual: true,
                          boundaryLocked: explicitLockedEndTurns.has(enclosingManual.endTurn),
                        }),
                      )
                    }
                    continue
                  }
                  reconciled.push(
                    Object.assign({}, ph, {
                      boundaryLocked: explicitLockedEndTurns.has(ph.endTurn),
                    }),
                  )
                }
                return reconciled.map((p, idx) => Object.assign({}, p, { ordinal: idx + 1 }))
              })()
            : accumulatedPhases

        const firstTurnObj = rangeTurns[0]
        const lastTurnObj = rangeTurns[rangeTurns.length - 1]

        // Archived/tail-capped single-topic fallback: if an archived session ran cleanly with
        // allowTailCapAtTurn === toT and the Agent returned 0 phases because the whole span was
        // one coherent topic, synthesize 1 clean closed chapter so archived organizing never stalls.
        const finalPhases =
          reconciledPhases.length === 0 && allowTailCapAtTurn === toT && rangeTurns.length >= 1
            ? (() => {
                const files = new Set()
                for (const t of rangeTurns) {
                  for (const f of t.createdFiles || []) files.add(f)
                  for (const f of t.modifiedFiles || []) files.add(f)
                }
                const firstRawTitle = clampChars(
                  firstTurnObj.title22 || firstTurnObj.userText || firstTurnObj.userSummary || '',
                  18,
                )
                const matchedManual = preservedManualTitles.find(
                  (m) => m.startTurn === firstTurnObj.turn && m.endTurn === lastTurnObj.turn,
                )
                const title18 =
                  (matchedManual && matchedManual.title18) ||
                  firstRawTitle ||
                  `阶段 #${firstTurnObj.turn}–#${lastTurnObj.turn}`
                const oneLine36 =
                  clampChars(firstTurnObj.summary200 || lastTurnObj.summary200 || firstTurnObj.fullText || '', 36) ||
                  `完成第 #${firstTurnObj.turn}–#${lastTurnObj.turn} 轮对话`
                const recap200 =
                  clampChars(
                    rangeTurns
                      .map((t) => t.summary200 || t.title22 || clampChars(t.userText || '', 60))
                      .filter(Boolean)
                      .slice(0, 3)
                      .join('；'),
                    200,
                  ) || oneLine36
                return [
                  {
                    phaseId: `ph-${firstTurnObj.turn}-${lastTurnObj.turn}-${Number(lastTurnObj.endSeq || lastTurnObj.seq) || 0}`,
                    ordinal: 1,
                    startTurn: firstTurnObj.turn,
                    endTurn: lastTurnObj.turn,
                    startSeq: Number(firstTurnObj.startSeq || firstTurnObj.seq) || 0,
                    endSeq: Number(lastTurnObj.endSeq || lastTurnObj.seq) || 0,
                    startAnswerHash: String(
                      firstTurnObj.answerHash || computeTurnAnswerHash(firstTurnObj.fullText || ''),
                    ),
                    endAnswerHash: String(lastTurnObj.answerHash || computeTurnAnswerHash(lastTurnObj.fullText || '')),
                    phaseType: files.size > 0 ? 'implement' : 'discuss',
                    title18,
                    status: 'done',
                    oneLine36,
                    recap200,
                    titleManual: Boolean(matchedManual),
                    boundaryLocked: explicitLockedEndTurns.has(lastTurnObj.turn),
                    frozen: true,
                    fileCount: files.size,
                    addedLines: 0,
                    deletedLines: 0,
                    rationale: normalizeRationaleObject(
                      {
                        source: 'agent',
                        cutSummary: '已归档会话单一主题自动收尾归档为完整章节',
                        confidence: 'high',
                        clues: [],
                      },
                      { source: 'agent' },
                    ),
                  },
                ]
              })()
            : reconciledPhases

        const rangeFromSeq = Number(firstTurnObj.startSeq || firstTurnObj.seq) || 0
        const rangeToSeq = Number(lastTurnObj.endSeq || lastTurnObj.seq) || Number.MAX_SAFE_INTEGER

        const syncForksAfterSave = async (savedPhasesToSync) => {
          if (typeof store.syncRangePhasesToForks !== 'function') return 0
          try {
            const syncRes = await store.syncRangePhasesToForks({
              sessionId: sid,
              fromSeq: rangeFromSeq,
              toSeq: rangeToSeq,
              phases: savedPhasesToSync,
            })
            return Number(syncRes && syncRes.syncedSessions) || 0
          } catch (err) {
            onLog({
              event: 'phase-range-fork-sync-error',
              sessionId: sid,
              message: String((err && err.message) || err).slice(0, 200),
            })
            return 0
          }
        }

        if (effectiveScope === 'incremental') {
          if (finalPhases.length > 0) {
            const saved = await store.replacePhasesInRange({
              sessionId: sid,
              fromSeq: rangeFromSeq,
              toSeq: rangeToSeq,
              phases: finalPhases,
            })
            const synced = await syncForksAfterSave(finalPhases)
            job.phaseCount = saved.phases.length
            job.addedCount = finalPhases.length
            job.syncedForkCount = synced
            job.message =
              synced > 0
                ? `已新增 ${finalPhases.length} 个章节，并同步至 ${synced} 个关联 fork`
                : `已新增 ${finalPhases.length} 个章节，右键章头可查看依据`
          } else {
            job.phaseCount = existingPhases.length
            job.addedCount = 0
            job.syncedForkCount = 0
            job.message = '未发现新话题切换，暂未切分'
          }
        } else if (finalPhases.length > 0) {
          const saved = await store.replacePhasesInRange({
            sessionId: sid,
            fromSeq: rangeFromSeq,
            toSeq: rangeToSeq,
            phases: finalPhases,
          })
          const synced = await syncForksAfterSave(finalPhases)
          job.phaseCount = saved.phases.length
          job.addedCount = finalPhases.length
          job.syncedForkCount = synced
          job.message =
            synced > 0
              ? `已划分 ${finalPhases.length} 个章节，并同步至 ${synced} 个关联 fork`
              : `已划分 ${finalPhases.length} 个章节，右键章头可查看依据`
        } else {
          job.phaseCount = existingPhases.length
          job.addedCount = 0
          job.syncedForkCount = 0
          job.message = '未发现新话题切换，已保留现有章节'
        }

        job.stage = 'done'
        job.stageLabel = job.message
        job.status = 'done'
      } catch (error) {
        if (job.cancelled || disposed) {
          job.status = 'cancelled'
        } else {
          job.status = 'error'
          job.error = String((error && error.message) || error || 'organize-failed')
        }
      }
    })()

    return { ok: true, job: snapshotJob(job) }
  }

  function getOrganizeStatus(sessionId) {
    const sid = String(sessionId || '').trim()
    return snapshotJob(organizeJobs.get(sid) || null)
  }

  function cancelOrganize(sessionId) {
    const sid = String(sessionId || '').trim()
    const job = organizeJobs.get(sid)
    if (!job || job.status !== 'running') return { ok: true, cancelled: false }
    job.cancelled = true
    job.status = 'cancelled'
    try {
      job.controller.abort()
    } catch {
      /* ignore */
    }
    if (job.agentSessionId) {
      safeCancelSession(getSessionController(), job.agentSessionId)
    }
    return { ok: true, cancelled: true }
  }

  function dispose() {
    disposed = true
    const controller = getSessionController()
    for (const sid of Array.from(activeAgentSessionIds)) {
      safeCancelSession(controller, sid)
    }
    for (const job of organizeJobs.values()) {
      job.cancelled = true
      if (job.agentSessionId) {
        safeCancelSession(controller, job.agentSessionId)
      }
      try {
        job.controller.abort()
      } catch {
        /* ignore */
      }
    }
    organizeJobs.clear()
    backfillAttemptedSids.clear()
  }

  return {
    getPhases,
    detectBoundary,
    summarizeSpans,
    saveManual,
    rejectCut,
    startOrganizeHistory,
    getOrganizeStatus,
    cancelOrganize,
    dispose,
  }
}

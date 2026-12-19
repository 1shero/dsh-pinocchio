// Native-transcript alignment helpers (wave 8 / P0 + full native DSH alignment).
//
// Ported/adapted from deepseek-harness (commit 4b399c39):
//   - packages/client/ui-tool/src/client/tool/models/tool-call-model.ts
//   - packages/client/ui-chat/src/client/chat/token-format.ts
//   - packages/client/ui-chat/src/client/conversation-nodes/turn-tail.ts
// Copyright (c) DeepSeek — MIT. See THIRD_PARTY_NOTICES.md.
//
// Pure functions over the conversation row model. Zero DOM, React, or module state.
import { formatTokens } from '../core/format.js'
import { parseApplyPatchSections } from '../core/ai-text-diff.js'
import { rowText, toolArguments, toolDiff } from './rows.js'
import { toolGlyph } from './dsh-primitives.js'

const TOOL_VARIANTS = Object.freeze({
  read: Object.freeze({ variant: 'read', glyph: '▤' }),
  write: Object.freeze({ variant: 'write', glyph: '✎' }),
  edit: Object.freeze({ variant: 'edit', glyph: '✎' }),
  bash: Object.freeze({ variant: 'bash', glyph: '▶' }),
  code: Object.freeze({ variant: 'code', glyph: '{}' }),
  search: Object.freeze({ variant: 'search', glyph: '⌕' }),
  others: Object.freeze({ variant: 'others', glyph: '◆' }),
})

const TOOL_KINDS = Object.freeze({
  read: 'read',
  read_image: 'read',
  readImage: 'read',
  web_fetch: 'read',
  webFetch: 'search',
  write: 'write',
  edit: 'edit',
  apply_patch: 'edit',
  pwsh: 'bash',
  bash: 'bash',
  shell: 'bash',
  terminal: 'bash',
  exec_command: 'bash',
  write_stdin: 'bash',
  code: 'code',
  run_code: 'code',
  cua_run_code: 'code',
  glob: 'search',
  grep: 'search',
  web_search: 'search',
  webSearch: 'search',
  cordis_inspect: 'read',
  cordis_inspect_list: 'read',
  cordis_inspect_query: 'read',
  cordis_package_inspect: 'read',
  cordis_runtime_inspect: 'read',
  document_render: 'read',
  document_convert: 'write',
  document_recalculate: 'edit',
  office_render: 'read',
  office_convert: 'write',
  office_recalculate: 'edit',
})

const TOOL_ACTIONS = Object.freeze({
  read: '读取',
  read_image: '读取图片',
  readImage: '读取',
  write: '写入',
  edit: '编辑',
  apply_patch: '应用补丁',
  pwsh: '运行命令',
  bash: '运行命令',
  shell: '运行命令',
  terminal: '运行命令',
  exec_command: '运行命令',
  write_stdin: '写入输入',
  code: '代码',
  run_code: '运行代码',
  cua: '操作电脑',
  cua_run_code: '运行代码',
  glob: '搜索',
  grep: '搜索',
  web_search: '网页搜索',
  webSearch: '搜索',
  web_fetch: '网页获取',
  webFetch: '网页获取',
  present: '交付文件',
  todo_write: '更新任务',
  ask_user_question: '向你提问',
  request_user_input: '向你提问',
  create_goal: '创建目标',
  get_goal: '查看目标',
  update_goal: '更新目标',
  subagent: '创建子智能体',
  subagent_fork: '派生子智能体',
  list_agents: '查看子智能体',
  list_subagent_models: '查看可用模型',
  send_message: '发送消息',
  session_send_message: '发送消息',
  interrupt_agent: '中断智能体',
  wait_agent: '等待消息…',
  spawn_teammate: '创建队友',
  schedule_create: '创建定时任务',
  schedule_list: '查看定时任务',
  schedule_view: '查看定时任务',
  schedule_edit: '编辑定时任务',
  schedule_delete: '删除定时任务',
  schedule_update: '更新定时任务',
  cordis_inspect: '检查运行时',
  cordis_inspect_list: '检查运行时',
  cordis_inspect_query: '检查运行时',
  cordis_package_inspect: '检查包',
  cordis_runtime_inspect: '检查运行时',
  cordis_run: '运行插件',
  cordis_stop: '停止插件',
  cordis_undefine: '移除插件',
  document_render: '渲染文档',
  document_convert: '转换文档',
  document_recalculate: '重算表格',
  office_render: '渲染文档',
  office_convert: '转换文档',
  office_recalculate: '重算表格',
  enter_worktree: '进入工作树',
  create_worktree: '创建工作树',
  lsp: '代码语言服务',
})

const STATUS_TEXT = Object.freeze({
  preparing: '正在准备调用',
  running: '运行中',
  ok: '完成',
  error: '失败',
  stopped: '已停止',
})

const PRESENT_STATUS_TEXT = Object.freeze({
  preparing: '准备交付',
  running: '正在交付',
  ok: '已交付',
  error: '交付失败',
  stopped: '已中断',
})

/**
 * Parse trailing shell exit status markers owned by `@deepseek-ai/dsh-shell/render`
 * (ported from `ui-tool/src/client/tool/models/terminal-card-model.ts`).
 * Absence of a marker on a settled non-error shell result means exit code 0.
 */
export function parseTerminalExitStatus(text) {
  const value = String(text == null ? '' : text)
  const signal = /\n\[killed by signal: ([^\]\n]+)\]$/.exec(value)
  if (signal && signal[1] !== undefined) {
    return { output: value.slice(0, signal.index), signal: signal[1] }
  }
  const exit = /\n\[exit code: (-?\d+|null)\]$/.exec(value)
  if (exit && exit[1] !== undefined) {
    return {
      output: value.slice(0, exit.index),
      exitCode: exit[1] === 'null' ? null : Number(exit[1]),
    }
  }
  return { output: value, exitCode: 0 }
}

/** Extract declared deliverable file entries from a `present` tool call's arguments. */
export function presentFilesFromArgs(args) {
  if (!args || typeof args !== 'object') return []
  const rawList = Array.isArray(args.files)
    ? args.files
    : typeof args.path === 'string' && args.path.trim()
      ? [{ path: args.path, description: typeof args.description === 'string' ? args.description : '' }]
      : []
  const out = []
  for (let index = 0; index < rawList.length; index += 1) {
    const file = rawList[index]
    if (typeof file === 'string' && file.trim()) {
      out.push({ path: file.trim(), description: '', index })
      continue
    }
    if (!file || typeof file !== 'object' || typeof file.path !== 'string' || !file.path.trim()) continue
    out.push({
      path: file.path.trim(),
      description: typeof file.description === 'string' ? file.description : '',
      index,
    })
  }
  return out
}

const STATUS_STATE = Object.freeze({
  preparing: 'preparing',
  running: 'running',
  ok: 'ok',
  error: 'error',
  stopped: 'stopped',
})

function positiveTurn(row) {
  const turn = Number(row && row.turn)
  return Number.isFinite(turn) && turn > 0 ? Math.floor(turn) : 0
}

function nonNegativeInt(value) {
  const num = Number(value)
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : null
}

function firstLine(value) {
  const text = String(value == null ? '' : value)
  const index = text.indexOf('\n')
  return (index >= 0 ? text.slice(0, index) : text).trim()
}

function stripMarkdownMarks(value) {
  return String(value || '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/`/g, '')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function firstContentLine(text, skipFences) {
  const lines = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (skipFences && /^(```|~~~)/.test(line)) continue
    return stripMarkdownMarks(line)
  }
  return ''
}

function paragraphs(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((value) => value.trim())
    .filter(Boolean)
}

/**
 * Format an exact integer token count with thousands commas (from native `token-format.ts`).
 */
export function formatExactTokens(value) {
  const num = nonNegativeInt(value)
  if (num === null) return '0'
  const digits = String(num)
  const groups = []
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end))
  }
  return groups.join(',')
}

/**
 * Display-ready cache-hit share without rounding a partial hit to 100%
 * (ported from native `token-format.ts`).
 */
export function formatCacheHitPercent(cacheReadTokens, promptTokens, decimalPlaces = 1) {
  const read = nonNegativeInt(cacheReadTokens)
  const prompt = nonNegativeInt(promptTokens)
  if (read === null || prompt === null || prompt === 0) return null
  if (read >= prompt) return '100'
  const pct = (read / prompt) * 100
  const factor = decimalPlaces === 0 ? 1 : 10
  const rounded = Math.round(pct * factor) / factor
  if (rounded >= 100) return decimalPlaces === 0 ? '99' : '99.9'
  return decimalPlaces === 0 ? String(Math.round(rounded)) : String(rounded).replace(/\.0$/, '')
}

/**
 * One-line preview for a reasoning block.
 */
export function reasoningPreview(text, options) {
  const running = Boolean(options && options.running)
  const value = String(text == null ? '' : text)
  if (!value.trim()) return ''
  if (!running) return firstContentLine(value, true)
  const normalized = value.replace(/\r\n?/g, '\n')
  const complete = /\n\s*\n\s*$/.test(normalized)
  const list = paragraphs(normalized)
  if (list.length === 0) return ''
  if (complete) return firstContentLine(list[list.length - 1], true)
  if (list.length < 2) return ''
  return firstContentLine(list[list.length - 2], true)
}

/**
 * Single-line tool model: leading variant/iconGlyph, action title, summary
 * (path/command/query), diff totals, exit code and the screen-reader state.
 */
export function toolRowModel(row) {
  const source = row && typeof row === 'object' ? row : {}
  const name = String(source.name || '')
  const kind =
    TOOL_KINDS[name] || (name.startsWith('terminal_') ? 'bash' : name.endsWith('_inspect') ? 'search' : 'others')
  const variant = TOOL_VARIANTS[kind] || TOOL_VARIANTS.others
  const args = toolArguments(source)
  const path = typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : ''
  const command =
    typeof args.description === 'string' && args.description.trim()
      ? args.description.trim()
      : typeof args.command === 'string'
        ? args.command
        : typeof args.script === 'string'
          ? args.script
          : ''
  const pattern = typeof args.pattern === 'string' ? args.pattern : ''
  const query =
    typeof args.query === 'string'
      ? args.query
      : Array.isArray(args.queries) && args.queries.length > 0
        ? args.queries.join(', ')
        : typeof args.url === 'string'
          ? args.url
          : ''
  const rawStatus = String(source.status || 'running')
  const state = STATUS_STATE[rawStatus] || (rawStatus === 'ok' ? 'ok' : 'running')
  let summary = ''
  if (kind === 'read' || kind === 'write' || kind === 'edit') summary = path || query
  else if (kind === 'bash') summary = command
  else if (kind === 'search') summary = pattern || query || path
  else if (kind === 'code') summary = typeof args.description === 'string' ? args.description : name
  else if (name === 'present') {
    const presentFiles = presentFilesFromArgs(args)
    summary = presentFiles.length > 0 ? presentFiles.map((file) => file.path).join(', ') : ''
  } else if (name === 'subagent' || name === 'subagent_fork') {
    const desc = typeof args.description === 'string' ? firstLine(args.description) : ''
    const promptLine = typeof args.prompt === 'string' ? firstLine(args.prompt) : ''
    summary = desc || promptLine || ''
  } else if (kind === 'others') {
    const label =
      typeof args.title === 'string'
        ? args.title
        : typeof args.description === 'string'
          ? args.description
          : typeof args.objective === 'string'
            ? args.objective
            : typeof args.task === 'string'
              ? args.task
              : name === 'cua' && typeof args.method === 'string' && args.method.trim()
                ? args.method.trim()
                : path || command || query
    summary = label || name
  }
  let muted = ''
  if (state === 'error' && name !== 'present') muted = firstLine(source.result)
  if (muted) summary = muted
  const exitCode =
    Number.isFinite(Number(source.exitCode)) && source.exitCode !== null && source.exitCode !== ''
      ? Number(source.exitCode)
      : Number.isFinite(Number(source.exit_code)) && source.exit_code !== null && source.exit_code !== ''
        ? Number(source.exit_code)
        : null
  const diff = toolDiff(source)
  return {
    variant: variant.variant,
    glyph: variant.glyph,
    iconGlyph: toolGlyph(variant.variant, name),
    action: TOOL_ACTIONS[name] || '工具调用',
    name,
    summary,
    summaryTitle: summary || path || command || pattern || query || name,
    state,
    stateText:
      name === 'present'
        ? PRESENT_STATUS_TEXT[state] || PRESENT_STATUS_TEXT.running
        : STATUS_TEXT[rawStatus] || STATUS_TEXT.running,
    presentStatus: name === 'present' ? PRESENT_STATUS_TEXT[state] || PRESENT_STATUS_TEXT.running : '',
    errorSummary: muted,
    diff,
    exitCode,
  }
}

/**
 * Per-assistant-row aggregates keyed by stable row key, including full native
 * token breakdown buckets for `TurnUsagePanel`.
 */
function collectAssistantStats(source) {
  const stats = new Map()
  for (const row of source) {
    if (!row || row.kind !== 'assistant') continue
    if (!positiveTurn(row)) continue
    const key = typeof row.key === 'string' ? row.key : ''
    if (!key) continue
    const usage = row.usage && typeof row.usage === 'object' ? row.usage : null
    const input = usage ? nonNegativeInt(usage.inputTokens) : null
    const output = usage ? nonNegativeInt(usage.outputTokens) : null
    const cacheRead = usage ? nonNegativeInt(usage.cacheReadTokens) : null
    const cacheWrite = usage ? nonNegativeInt(usage.cacheWriteTokens) : null
    const reasoning = usage ? nonNegativeInt(usage.reasoningTokens) : null
    const explicitTotal = usage ? nonNegativeInt(usage.totalTokens) : null
    const spent = explicitTotal !== null ? explicitTotal : (input || 0) + (output || 0)
    const time = Number(row.time) || 0
    const text = rowText(row)
    const seq = Number(row.seq)
    const route =
      row.route && typeof row.route === 'object' && (row.route.provider || row.route.model)
        ? { provider: String(row.route.provider || ''), model: String(row.route.model || '') }
        : null
    const previous = stats.get(key)
    const routes = previous ? previous.routes.slice() : []
    if (route && !routes.some((r) => r.provider === route.provider && r.model === route.model)) {
      routes.push(route)
    }
    const prevInput = previous ? previous.inputTokens : 0
    const prevOutput = previous ? previous.outputTokens : 0
    const prevCacheRead = previous ? previous.cacheReadTokens : null
    const prevCacheWrite = previous ? previous.cacheWriteTokens : null
    const prevReasoning = previous ? previous.reasoningTokens : null
    stats.set(key, {
      usageTokens: (previous ? previous.usageTokens : 0) + (Number.isFinite(spent) ? spent : 0),
      inputTokens: prevInput + (input || 0),
      outputTokens: prevOutput + (output || 0),
      cacheReadTokens: cacheRead !== null ? (prevCacheRead || 0) + cacheRead : prevCacheRead,
      cacheWriteTokens: cacheWrite !== null ? (prevCacheWrite || 0) + cacheWrite : prevCacheWrite,
      reasoningTokens: reasoning !== null ? (prevReasoning || 0) + reasoning : prevReasoning,
      routes,
      time: Math.max(previous ? previous.time : 0, time),
      text: (previous ? previous.text : []).concat(text ? [text] : []),
      forkSeq: text && Number.isFinite(seq) && seq > 0 ? seq : previous ? previous.forkSeq : 0,
    })
  }
  return stats
}

function runStats(memberKeys, assistantStats) {
  const merged = {
    usageTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    routes: [],
    time: 0,
    text: [],
    forkSeq: 0,
  }
  for (const key of memberKeys) {
    const entry = assistantStats.get(key)
    if (!entry) continue
    merged.usageTokens += entry.usageTokens
    merged.inputTokens += entry.inputTokens
    merged.outputTokens += entry.outputTokens
    if (entry.cacheReadTokens !== null) {
      merged.cacheReadTokens = (merged.cacheReadTokens || 0) + entry.cacheReadTokens
    }
    if (entry.cacheWriteTokens !== null) {
      merged.cacheWriteTokens = (merged.cacheWriteTokens || 0) + entry.cacheWriteTokens
    }
    if (entry.reasoningTokens !== null) {
      merged.reasoningTokens = (merged.reasoningTokens || 0) + entry.reasoningTokens
    }
    for (const route of entry.routes || []) {
      if (!merged.routes.some((r) => r.provider === route.provider && r.model === route.model)) {
        merged.routes.push(route)
      }
    }
    if (entry.time > merged.time) merged.time = entry.time
    for (const text of entry.text) merged.text.push(text)
    if (entry.forkSeq > 0) merged.forkSeq = entry.forkSeq
  }
  return merged
}

function buildTokenUsage(stats) {
  if (!stats || !(stats.usageTokens > 0)) return null
  const cacheRead = stats.cacheReadTokens
  const cacheWrite = stats.cacheWriteTokens
  const totalInput = Math.max(0, stats.inputTokens || Math.max(0, stats.usageTokens - stats.outputTokens))
  const uncachedInputTokens = Math.max(0, totalInput - (cacheRead || 0) - (cacheWrite || 0))
  const out = {
    totalTokens: stats.usageTokens,
    uncachedInputTokens,
    outputTokens: stats.outputTokens,
  }
  if (cacheRead !== null) out.cacheReadTokens = cacheRead
  if (cacheWrite !== null) out.cacheWriteTokens = cacheWrite
  if (stats.reasoningTokens !== null) out.reasoningTokens = stats.reasoningTokens
  if (stats.routes && stats.routes.length > 0) out.routes = stats.routes
  return out
}

function collectFallbackPresented(source) {
  const byTurn = new Map()
  for (const row of source || []) {
    if (!row || row.kind !== 'tool' || row.name !== 'present' || row.status !== 'ok') continue
    const turn = positiveTurn(row)
    if (!turn) continue
    const files = presentFilesFromArgs(toolArguments(row))
    if (files.length === 0) continue
    const existing = byTurn.get(turn) || []
    const seq = Number(row.seq) || 0
    for (const file of files) {
      existing.push({
        path: file.path,
        description: file.description || '',
        seq,
        index: file.index,
      })
    }
    byTurn.set(turn, existing)
  }
  return byTurn
}

function dedupePresented(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const byPath = new Map()
  for (let i = 0; i < entries.length; i += 1) {
    const file = entries[i]
    if (!file || typeof file !== 'object' || typeof file.path !== 'string' || !file.path.trim()) continue
    byPath.set(file.path, {
      path: file.path,
      description: typeof file.description === 'string' ? file.description : '',
      seq: Number(file.seq) || 0,
      index: Number.isFinite(Number(file.index)) ? Number(file.index) : i,
    })
  }
  return Array.from(byPath.values())
}

function baseNameOfPath(filePath) {
  const clean = String(filePath || '').replace(/[\\/]+$/, '')
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return slash >= 0 ? clean.slice(slash + 1) : clean
}

function mergeTurnPresented(eventEntries, fallbackEntries) {
  const primary = Array.isArray(eventEntries) ? eventEntries : []
  const fallback = Array.isArray(fallbackEntries) ? fallbackEntries : []
  if (primary.length === 0) return fallback
  if (fallback.length === 0) return primary
  const seenPaths = new Set(
    primary.map((item) =>
      String(item.path || '')
        .replace(/\\/g, '/')
        .toLowerCase(),
    ),
  )
  const seenBases = new Set(primary.map((item) => baseNameOfPath(item.path).toLowerCase()))
  const merged = primary.slice()
  for (const item of fallback) {
    const norm = String(item.path || '')
      .replace(/\\/g, '/')
      .toLowerCase()
    const base = baseNameOfPath(item.path).toLowerCase()
    if (seenPaths.has(norm) || seenBases.has(base)) continue
    seenPaths.add(norm)
    seenBases.add(base)
    merged.push(item)
  }
  return merged
}

function inferToolRowTurns(rows) {
  const list = Array.isArray(rows) ? rows : []
  const turns = new Array(list.length).fill(0)
  let currentTurn = 0
  for (let i = 0; i < list.length; i += 1) {
    const r = list[i]
    if (!r || typeof r !== 'object') continue
    if (r.kind === 'user' || r.kind === 'turn-trigger') {
      currentTurn = 0
      continue
    }
    const own = positiveTurn(r)
    if (own > 0) {
      currentTurn = own
      turns[i] = own
    } else if (r.kind === 'tool') {
      turns[i] = currentTurn
    }
  }
  let nextTurn = 0
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const r = list[i]
    if (!r || typeof r !== 'object') continue
    if (r.kind === 'user' || r.kind === 'turn-trigger') {
      nextTurn = 0
      continue
    }
    const own = positiveTurn(r)
    if (own > 0) {
      nextTurn = own
    } else if (r.kind === 'tool' && turns[i] === 0) {
      turns[i] = nextTurn
    }
  }
  return turns
}

function isShellToolName(name) {
  const n = String(name || '')
    .trim()
    .toLowerCase()
  return (
    n === 'bash' ||
    n === 'pwsh' ||
    n === 'powershell' ||
    n === 'shell' ||
    n === 'run_command' ||
    n === 'exec_command' ||
    n === 'write_stdin' ||
    n === 'terminal' ||
    n.startsWith('terminal_')
  )
}

/**
 * Extract git commits created by shell tool calls within each turn, e.g.
 * `[main 5b99451] fix: ...` or `[main (root-commit) a1b2c3d] init`.
 */
export function collectTurnCommits(source) {
  const byTurn = new Map()
  const rows = Array.isArray(source) ? source : []
  if (rows.length === 0) return byTurn
  const turns = inferToolRowTurns(rows)
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (!row || row.kind !== 'tool') continue
    const status = String(row.status || 'ok')
    if (status === 'error' || status === 'stopped') continue
    if (!isShellToolName(row.name)) continue
    const result = typeof row.result === 'string' ? row.result : ''
    if (!result || result.indexOf('[') < 0) continue
    const turn = turns[i] || positiveTurn(row)
    if (!turn) continue
    const args = toolArguments(row)
    const cmdText = String(args.command || args.CommandLine || args.script || row.arguments || '')
    const hasGitCommitCmd = /\bgit\b[\s\S]*\bcommit\b/i.test(cmdText)
    const hasGitStatLine = /\b\d+\s+files?\s+changed\b|\bcreate mode\s+\d+\b|\bdelete mode\s+\d+\b/i.test(result)
    if (!hasGitCommitCmd && !hasGitStatLine) continue
    const re = /^\[([^\]]+?)(?:\s+\(root-commit\))?\s+([0-9a-f]{7,40})\]\s+(.+)$/gim
    let match = re.exec(result)
    while (match) {
      const branch = String(match[1] || '').trim()
      const sha = String(match[2] || '').trim()
      const shortSha = sha.slice(0, 7)
      const subject = String(match[3] || '')
        .trim()
        .slice(0, 80)
      if (sha) {
        let list = byTurn.get(turn)
        if (!list) {
          list = []
          byTurn.set(turn, list)
        }
        if (!list.some((item) => item.shortSha.toLowerCase() === shortSha.toLowerCase())) {
          list.push({ sha, shortSha, branch, subject })
        }
      }
      match = re.exec(result)
    }
  }
  return byTurn
}

function collectFallbackChanges(source) {
  const byTurn = new Map()
  const rows = Array.isArray(source) ? source : []
  // Infer missing turn numbers forward/backward within user-bounded runs so
  // edit/write tool calls without explicit `row.turn` still attribute cleanly.
  const turns = inferToolRowTurns(rows)

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (!row || row.kind !== 'tool') continue
    const status = String(row.status || 'ok')
    if (status === 'error' || status === 'stopped') continue
    const rawName = String(row.name || '')
      .trim()
      .toLowerCase()
    const name = rawName === 'edit_file' ? 'edit' : rawName === 'write_file' ? 'write' : rawName
    if (name !== 'edit' && name !== 'write' && name !== 'apply_patch') continue
    const turn = turns[i] || positiveTurn(row)
    if (!turn) continue
    const args = toolArguments(row)
    const diff = toolDiff(row)

    let fileMap = byTurn.get(turn)
    if (!fileMap) {
      fileMap = new Map()
      byTurn.set(turn, fileMap)
    }

    const recordFile = (rawPath, fileStatus, added, deleted) => {
      const cleanPath = String(rawPath || '').trim()
      if (!cleanPath) return
      const key = cleanPath.replace(/\\/g, '/').toLowerCase()
      const prev = fileMap.get(key)
      if (prev) {
        prev.added += added
        prev.deleted += deleted
        if (prev.status !== fileStatus) prev.status = 'modified'
      } else {
        fileMap.set(key, { path: cleanPath, status: fileStatus, added, deleted })
      }
    }

    const directPath = String(args.path || args.file_path || args.filePath || '').trim()
    if (directPath) {
      recordFile(directPath, name === 'write' ? 'added' : 'modified', diff ? diff.added : 0, diff ? diff.removed : 0)
    } else if (name === 'apply_patch') {
      const sections = parseApplyPatchSections(args.patch || args.input || args.content || '')
      for (const sec of sections) {
        recordFile(
          sec.path,
          sec.op === 'Add' ? 'added' : sec.op === 'Delete' ? 'deleted' : 'modified',
          sec.added,
          sec.removed,
        )
      }
    }
  }

  const out = new Map()
  for (const [turn, fileMap] of byTurn.entries()) {
    const files = Array.from(fileMap.values())
    if (files.length === 0) continue
    let added = 0
    let deleted = 0
    for (const f of files) {
      added += f.added
      deleted += f.deleted
    }
    out.set(turn, {
      available: true,
      source: 'tool-calls',
      total: files.length,
      added,
      deleted,
      files,
    })
  }
  return out
}

function collectTurnMaxSeq(source) {
  const byTurn = new Map()
  const rows = Array.isArray(source) ? source : []
  let currentTurn = 0
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (row.kind === 'user' || row.kind === 'turn-trigger') {
      currentTurn = 0
      continue
    }
    const own = positiveTurn(row)
    const turn = own || currentTurn
    if (own > 0) currentTurn = own
    const seq = Number(row.seq)
    if (turn > 0 && Number.isFinite(seq) && seq > 0) {
      const prev = byTurn.get(turn) || 0
      if (seq > prev) byTurn.set(turn, Math.floor(seq))
    }
  }
  return byTurn
}

function turnTailRow(
  turn,
  anchorKey,
  lastTextAnchorKey,
  stats,
  diffSeq,
  changes,
  fallbackChanges,
  commits,
  presented,
  key,
  memberKeys,
  textMemberCount,
) {
  const changesSeq = changes && changes[turn] ? Number(changes[turn].seq) || 0 : 0
  const presentedFiles = dedupePresented(presented)
  const tokenUsage = buildTokenUsage(stats)
  const row = {
    kind: 'turn-tail',
    key,
    turn,
    anchorKey,
    lastTextAnchorKey: lastTextAnchorKey || anchorKey,
    seq: stats.forkSeq,
    forkSeq: stats.forkSeq,
    diffSeq: Math.max(Number(stats.forkSeq) || 0, Number(diffSeq) || 0),
    time: stats.time,
    usageTokens: stats.usageTokens,
    usage: stats.usageTokens ? formatTokens(stats.usageTokens) : '',
    text: stats.text.join('\n\n'),
    changesSeq,
    memberKeys: Array.isArray(memberKeys) ? memberKeys : [],
    singleAssistantBlock: textMemberCount === 1,
  }
  if (fallbackChanges && fallbackChanges.total > 0) row.fallbackChanges = fallbackChanges
  if (Array.isArray(commits) && commits.length > 0) row.commits = commits
  if (presentedFiles.length > 0) row.presented = presentedFiles
  if (tokenUsage) row.tokenUsage = tokenUsage
  return row
}

function tailHasContent(tail) {
  return Boolean(
    tail.text ||
    tail.forkSeq ||
    tail.usageTokens ||
    tail.time ||
    tail.changesSeq ||
    (tail.fallbackChanges && tail.fallbackChanges.total > 0) ||
    (Array.isArray(tail.commits) && tail.commits.length > 0) ||
    (Array.isArray(tail.presented) && tail.presented.length > 0),
  )
}

/**
 * Insert one `turn-tail` row after the last row of each turn run.
 */
export function applyTurnTails(rows, options) {
  const list = Array.isArray(rows) ? rows : []
  const config = options && typeof options === 'object' ? options : {}
  const source = Array.isArray(config.source) ? config.source : list
  const changes = config.changes && typeof config.changes === 'object' ? config.changes : null
  const presentedMap = config.presented && typeof config.presented === 'object' ? config.presented : null
  const fallbackPresented = collectFallbackPresented(source)
  const fallbackChanges = collectFallbackChanges(source)
  const turnCommits = collectTurnCommits(source)
  const turnMaxSeq = collectTurnMaxSeq(source)
  const assistantStats = collectAssistantStats(source)
  const tails = []
  const insertions = new Map()
  const anchors = new Set()
  const members = new Set()
  const emittedKeys = new Map()
  const pendingRuns = []
  const lastRunIndexByTurn = new Map()
  let run = null

  const finish = () => {
    if (!run) return
    const current = run
    run = null
    if (!current.hasAssistant || current.anchorIndex < 0) return
    const runIdx = pendingRuns.length
    pendingRuns.push(current)
    lastRunIndexByTurn.set(current.turn, runIdx)
  }

  const ensureRun = (turn) => {
    if (run && run.turn !== turn) finish()
    if (!run) {
      run = {
        turn,
        anchorIndex: -1,
        anchorKey: '',
        lastTextAnchorKey: '',
        hasAssistant: false,
        memberKeys: [],
      }
    }
  }

  for (let index = 0; index < list.length; index += 1) {
    const row = list[index]
    if (!row || typeof row !== 'object') {
      finish()
      continue
    }
    const kind = String(row.kind || '')
    const turn = positiveTurn(row)
    if (kind === 'turn-process') continue
    if (kind === 'assistant') {
      if (!turn) {
        finish()
        continue
      }
      ensureRun(turn)
      run.hasAssistant = true
      run.anchorIndex = index
      run.anchorKey = typeof row.key === 'string' ? row.key : ''
      if (run.anchorKey) {
        run.lastTextAnchorKey = run.anchorKey
        run.memberKeys.push(run.anchorKey)
      }
      continue
    }
    if (kind === 'process') {
      if (!turn) {
        finish()
        continue
      }
      ensureRun(turn)
      run.hasAssistant = true
      run.anchorIndex = index
      run.anchorKey = typeof row.key === 'string' ? row.key : ''
      if (Array.isArray(row.memberKeys)) {
        for (const memberKey of row.memberKeys) {
          if (typeof memberKey === 'string' && memberKey) run.memberKeys.push(memberKey)
        }
      }
      continue
    }
    if (kind === 'tool' || kind === 'tool-group') {
      if (turn) {
        ensureRun(turn)
        run.hasAssistant = true
      }
      if (run) {
        run.anchorIndex = index
        run.anchorKey = typeof row.key === 'string' ? row.key : ''
      }
      continue
    }
    if (kind === 'change') {
      if (run && (!turn || turn === run.turn)) {
        run.anchorIndex = index
        run.anchorKey = typeof row.key === 'string' ? row.key : ''
      } else if (turn && run && turn !== run.turn) {
        finish()
      }
      continue
    }
    finish()
  }
  finish()

  // Attach Host-turn-level workspace changes, fallback edits, commits and deliverables
  // ONLY to the final run of each Host `turn` so mid-turn wakeups (`subagent-settled`,
  // `notice`, etc.) never duplicate the exact same changed-files card across multiple bubbles.
  for (let runIdx = 0; runIdx < pendingRuns.length; runIdx += 1) {
    const current = pendingRuns[runIdx]
    const isFinalOfTurn = lastRunIndexByTurn.get(current.turn) === runIdx
    const stats = runStats(current.memberKeys, assistantStats)
    const count = (emittedKeys.get(current.turn) || 0) + 1
    const key = count > 1 ? 'turn-tail:' + current.turn + '#' + count : 'turn-tail:' + current.turn
    const turnPresented = isFinalOfTurn
      ? mergeTurnPresented(
          presentedMap && Array.isArray(presentedMap[current.turn]) ? presentedMap[current.turn] : null,
          fallbackPresented.get(current.turn) || null,
        )
      : null
    const assistantMemberKeys = current.memberKeys.filter((k) => assistantStats.has(k))
    const textMemberCount = assistantMemberKeys.filter((k) => {
      const entry = assistantStats.get(k)
      return Boolean(entry && Array.isArray(entry.text) && entry.text.length > 0)
    }).length
    const tail = turnTailRow(
      current.turn,
      current.anchorKey,
      current.lastTextAnchorKey,
      stats,
      turnMaxSeq.get(current.turn) || 0,
      isFinalOfTurn ? changes : null,
      isFinalOfTurn ? fallbackChanges.get(current.turn) || null : null,
      isFinalOfTurn ? turnCommits.get(current.turn) || null : null,
      turnPresented,
      key,
      assistantMemberKeys,
      textMemberCount,
    )
    tail.isFinalTurnTail = isFinalOfTurn
    if (!tailHasContent(tail)) continue
    emittedKeys.set(current.turn, count)
    tails.push(tail)
    insertions.set(current.anchorIndex, tail)
    anchors.add(current.anchorKey)
    for (const memberKey of current.memberKeys) {
      if (assistantStats.has(memberKey)) members.add(memberKey)
    }
  }

  const byAnchor = new Map()
  for (const tail of tails) {
    if (tail.anchorKey) byAnchor.set(tail.anchorKey, tail)
  }

  if (insertions.size === 0) return { rows: list, tails, anchors, members, byAnchor }
  const out = []
  for (let index = 0; index < list.length; index += 1) {
    out.push(list[index])
    const tail = insertions.get(index)
    if (tail) out.push(tail)
  }
  return { rows: out, tails, anchors, members, byAnchor }
}

const SUBAGENT_REASON_TITLES = Object.freeze({
  completed: '子智能体已完成任务',
  aborted: '子智能体任务已停止',
  error: '子智能体执行失败',
  'max-tokens': '子智能体已达 token 上限',
  refusal: '子智能体拒绝执行',
})

/**
 * Describe a waking TurnTrigger row from its recorded durable `source`
 * (ported from `packages/client/ui-chat/src/client/chat/turn-trigger.ts`).
 */
export function turnTriggerDetails(row) {
  const source = row && row.source && typeof row.source === 'object' && !Array.isArray(row.source) ? row.source : {}
  const kind = typeof source.kind === 'string' ? source.kind : ''
  const content = Array.isArray(row && row.content) ? row.content : []
  const hasText = Boolean(row && typeof row.text === 'string' && row.text.length > 0)
  switch (kind) {
    case 'retry':
      if (content.length === 0 && !hasText) {
        return { title: '已请求继续生成', icon: 'play-outline', compact: true }
      }
      return { title: '收到执行请求', icon: 'context-injection-outline' }
    case 'goal':
      return { title: '继续执行目标', icon: 'goal-outline' }
    case 'agent-message':
      return { title: '收到任务消息', icon: 'paper-plane-outline' }
    case 'team-message':
      return { title: '收到团队消息', icon: 'agent-preset-outline' }
    case 'subagent-settled': {
      const reason = source.stopReason
      let title = '子任务状态更新'
      if (typeof reason === 'string' && reason !== '') {
        title = SUBAGENT_REASON_TITLES[reason] || '子智能体异常结束'
      }
      return { title, icon: 'users-outline' }
    }
    case 'webhook':
      return source.provider === 'github'
        ? { title: '收到 GitHub 事件', icon: 'branch-outline' }
        : { title: '收到外部事件', icon: 'globe-outline' }
    case 'schedule':
      return { title: '自动化任务', icon: 'clock-outline' }
    case 'tool-jobs':
      return { title: '后台任务状态更新', icon: 'queue-outline' }
    case 'cordis-host-runner':
      return { title: '插件状态更新', icon: 'cordis-plugin-outline' }
    default:
      return { title: '收到执行请求', icon: 'context-injection-outline' }
  }
}

const KNOWN_CONTEXT_FORMS = Object.freeze({
  instructions: 1,
  catalog: 1,
  snapshot: 1,
  notice: 1,
  relay: 1,
  recall: 1,
})

function collectSourceStrings(record, member, field) {
  const list = record && Array.isArray(record[member]) ? record[member] : []
  const seen = []
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const val = typeof entry[field] === 'string' && entry[field].trim() ? entry[field].trim() : ''
    if (val && !seen.includes(val)) seen.push(val)
  }
  return seen
}

/**
 * Project a mid-turn `context` row into native `ContextInjectionRow` display data
 * (ported from `event-projection.ts` + `ContextInjectionRow.tsx` + `ContextBody.tsx`).
 */
export function contextInjectionModel(row) {
  const source = row && row.source && typeof row.source === 'object' && !Array.isArray(row.source) ? row.source : {}
  const kind = typeof source.kind === 'string' && source.kind.trim() ? source.kind.trim() : ''
  const rawForm = typeof source.form === 'string' && KNOWN_CONTEXT_FORMS[source.form] ? source.form : null

  let role = 'inject'
  let producerLabel = kind || null
  if (kind === 'session-reference') {
    role = 'recall'
    const labels = collectSourceStrings(source, 'references', 'label')
    producerLabel = labels.length > 0 ? labels.join(', ') : kind
  } else if (kind === 'agent-instructions') {
    const paths = collectSourceStrings(source, 'changes', 'path')
    producerLabel = paths.length > 0 ? paths.join(', ') : kind
  } else if (kind === 'skill-invocation') {
    const skillName = typeof source.name === 'string' && source.name.trim() ? source.name.trim() : ''
    producerLabel = skillName || kind
  }

  const rawText = String((row && row.text) || '')
  const explicitSummary =
    typeof source.summary === 'string' && source.summary.trim() ? source.summary.trim().replace(/\s+/g, ' ') : ''
  const fallbackSummary = !explicitSummary ? firstContentLine(rawText, false) : ''
  const summary = explicitSummary || fallbackSummary || null
  const relaySender =
    typeof source.senderSessionId === 'string' && source.senderSessionId.trim() ? source.senderSessionId.trim() : ''
  const hiddenKeys = rawForm ? { kind: 1, form: 1 } : { kind: 1 }
  if (rawForm === 'notice') hiddenKeys.summary = 1
  if (rawForm === 'relay') hiddenKeys.senderSessionId = 1

  const extraFields = []
  for (const [key, value] of Object.entries(source)) {
    if (hiddenKeys[key] || value === undefined || value === null || value === '') continue
    const formatted =
      typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : JSON.stringify(value)
    if (formatted) extraFields.push({ key, value: formatted })
  }

  return {
    role,
    title: role === 'recall' ? '上下文回忆' : '上下文注入',
    icon: 'context-injection-outline',
    producerLabel,
    summary,
    form: rawForm,
    relaySender,
    text: rawText,
    extraFields,
  }
}

/**
 * Date-aware local timestamp matching native `formatMessageClock`
 * (`HH:mm` today, `M月D日 HH:mm` this year, `Y年M月D日 HH:mm` earlier years).
 */
export function formatTriggerClock(time, now) {
  const ms = Number(time)
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return ''
  const n = new Date(Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now())
  const clock = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) {
    return clock
  }
  const md =
    d.getFullYear() === n.getFullYear()
      ? d.getMonth() + 1 + '月' + d.getDate() + '日'
      : d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日'
  return md + ' ' + clock
}

const DETAIL_STATUS_LABELS = Object.freeze({
  corrupt: '已损坏',
  unsupported: '不支持',
  unavailable: '不可用',
  running: '运行中',
  idle: '空闲',
  ready: '就绪',
  inactive: '未运行',
  provisioning: '准备中',
  failed: '失败',
  error: '失败',
  completed: '已完成',
  complete: '已完成',
  done: '已完成',
  pending: '待办',
  in_progress: '进行中',
  deleted: '已删除',
  killed: '已取消',
  blocked: '已阻塞',
  accepted: '已接收',
  queued: '已入队',
  exited: '已退出',
})

function detailRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonemptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function detailBadge(status) {
  const key = String(status || '')
  const tone =
    key === 'completed' || key === 'complete' || key === 'done' || key === 'accepted'
      ? 'success'
      : key === 'failed' || key === 'error'
        ? 'error'
        : key === 'blocked' || key === 'killed' || key === 'pending' || key === 'queued' || key === 'inactive'
          ? 'warning'
          : key === 'running' || key === 'in_progress' || key === 'provisioning'
            ? 'info'
            : 'neutral'
  return { label: DETAIL_STATUS_LABELS[key] || key, tone }
}

function parseDetailJson(text) {
  if (typeof text !== 'string' || !text.trim()) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function makeDetailList(items, summary, extra) {
  return Object.assign({ items, summary, caption: '调用结果', empty: '暂无结果' }, extra || null)
}

function subagentDetailsModel(args, text, meta) {
  const fields = []
  const description = typeof args.description === 'string' ? args.description : ''
  const prompt = typeof args.prompt === 'string' ? args.prompt : ''
  if (nonemptyString(description)) fields.push({ label: '智能体任务描述', value: description })
  const taskGroups = nonemptyString(prompt) ? [{ label: '任务内容', items: [{ description: prompt, fields: [] }] }] : []

  if (meta !== undefined && meta !== null) {
    if (!detailRecord(meta) || meta.kind !== 'activation') return null
    if (meta.name !== undefined && !nonemptyString(meta.name)) return null
    if (meta.subagentId !== undefined && !nonemptyString(meta.subagentId)) return null
    if (meta.name === undefined && meta.subagentId === undefined) return null
    if (meta.name !== undefined) fields.push({ label: '智能体名称', value: meta.name })
    if (meta.subagentId !== undefined) fields.push({ label: 'ID', value: meta.subagentId })
  } else {
    if (typeof text !== 'string' || text === '') return null
    const started = /^started (background subagent job|subagent) (\S+)$/u.exec(text.trim())
    if (started) {
      if (started[1] === 'background subagent job') fields.push({ label: '任务 ID', value: started[2] || '' })
      else fields.push({ label: 'ID', value: started[2] || '' })
    } else {
      const parsed = parseDetailJson(text)
      if (detailRecord(parsed) && (nonemptyString(parsed.name) || nonemptyString(parsed.subagentId))) {
        if (nonemptyString(parsed.name)) fields.push({ label: '智能体名称', value: parsed.name })
        if (nonemptyString(parsed.subagentId)) fields.push({ label: 'ID', value: parsed.subagentId })
      } else {
        return makeDetailList([{ title: '智能体回复', markdown: text, fields: [], groups: taskGroups }], '智能体回复')
      }
    }
  }
  return makeDetailList([{ title: '已启动', fields, groups: taskGroups }], description || firstLine(prompt))
}

function listAgentsDetailsModel(text, json) {
  const agents = detailRecord(json) ? json.agents : json
  if (Array.isArray(agents)) {
    const items = agents
      .filter((item) => detailRecord(item))
      .map((item) => {
        const title = nonemptyString(item.description)
          ? item.description
          : nonemptyString(item.name)
            ? item.name
            : nonemptyString(item.id)
              ? item.id
              : '子智能体'
        const subtitle =
          nonemptyString(item.description) && (nonemptyString(item.name) || nonemptyString(item.id))
            ? item.name || item.id
            : undefined
        const badge = typeof item.status === 'string' ? detailBadge(item.status) : undefined
        const fields = []
        if (nonemptyString(item.role)) fields.push({ label: '角色', value: item.role })
        if (nonemptyString(item.model)) fields.push({ label: '模型', value: item.model })
        return { title, subtitle, badge, fields }
      })
    return makeDetailList(items, items.length + ' 个智能体', { compact: true })
  }
  const memberText = String(text || '')
    .replace(/^Subagent capacity: running=\d+, limit=\d+\n/u, '')
    .trim()
  if (memberText === '(no subagents)') return makeDetailList([], '0 个智能体')
  if (!memberText) return null
  const items = []
  for (const line of memberText.split('\n')) {
    const match = /^(\S+) \[([^\]]+)\](?: parent=\S+ depth=\d+)?(?: — (.*))?$/u.exec(line)
    if (!match) return null
    const agent = match[1]
    const state = match[2]
    const title = match[3] || ''
    items.push({
      title: title || agent,
      subtitle: title ? agent : undefined,
      badge: detailBadge(state),
      fields: [],
    })
  }
  return makeDetailList(items, items.length + ' 个智能体', { compact: true })
}

/**
 * Derive a native `ToolDetailsModel` for structured control/agent tools
 * (ported from `ui-tool/src/client/tool/models/control-details-model.ts` & `details-card-model.ts`).
 */
export function buildToolDetailsModel(row) {
  if (!row || typeof row !== 'object' || row.status !== 'ok') return null
  const name = String(row.name || '')
  const args = toolArguments(row)
  const text = typeof row.result === 'string' ? row.result : ''
  if (name === 'subagent' || name === 'subagent_fork') {
    return subagentDetailsModel(args, text, row.meta)
  }
  if (name === 'todo_write' && Array.isArray(args.todos)) {
    const items = []
    for (const todo of args.todos) {
      if (!detailRecord(todo) || !nonemptyString(todo.content)) return null
      const st = todo.status
      if (st !== 'completed' && st !== 'in_progress' && st !== 'pending') return null
      items.push({
        title: todo.content.trim(),
        status: { value: st, label: DETAIL_STATUS_LABELS[st] || st },
        fields: [],
      })
    }
    return { items, empty: '暂无待办' }
  }
  if (!text) return null
  const json = parseDetailJson(text)
  const target =
    (typeof args.target === 'string' && args.target) ||
    (typeof args.agent === 'string' && args.agent) ||
    (typeof args.agent_id === 'string' && args.agent_id) ||
    (typeof args.sessionId === 'string' && args.sessionId) ||
    (typeof args.job_id === 'string' && args.job_id) ||
    ''
  switch (name) {
    case 'list_agents':
      return listAgentsDetailsModel(text, json)
    case 'send_message': {
      const status = detailRecord(json) ? json.status : undefined
      const msg = typeof args.message === 'string' ? args.message : undefined
      if (status === 'accepted' || status === 'queued') {
        const badge =
          status === 'queued' ? { label: '已入队', tone: 'warning' } : { label: '消息已送达', tone: 'success' }
        return makeDetailList([{ title: target || '子智能体', badge, fields: [], description: msg }], target)
      }
      if (target && text.trim() === 'message delivered to agent ' + target) {
        return makeDetailList(
          [{ title: target, badge: { label: '消息已送达', tone: 'success' }, fields: [], description: msg }],
          target,
        )
      }
      return null
    }
    case 'session_send_message':
      if (!detailRecord(json) || !nonemptyString(json.message_id)) return null
      return makeDetailList(
        [
          {
            title: typeof args.session_id === 'string' ? args.session_id : target,
            badge: { label: '已接收', tone: 'success' },
            fields: [{ label: '消息 ID', value: json.message_id }],
            description: typeof args.message === 'string' ? args.message : undefined,
          },
        ],
        typeof args.session_id === 'string' ? args.session_id : target,
      )
    case 'interrupt_agent':
      if (detailRecord(json) && typeof json.previousStatus === 'string') {
        return makeDetailList(
          [
            {
              title: target || '子智能体',
              badge: { label: '已请求中断', tone: 'warning' },
              fields: [{ label: '中断前状态', value: detailBadge(json.previousStatus).label }],
            },
          ],
          target,
        )
      }
      if (target && text.trim() === 'interrupt requested for agent ' + target) {
        return makeDetailList([{ title: target, badge: { label: '已请求中断', tone: 'warning' }, fields: [] }], target)
      }
      return null
    case 'wait_agent':
      if (!detailRecord(json) || typeof json.timedOut !== 'boolean') return null
      if (detailRecord(json.noProgress) && typeof json.noProgress.message === 'string') {
        return makeDetailList(
          [{ title: '没有正在运行的子智能体', description: json.noProgress.message, fields: [] }],
          '没有正在运行的子智能体',
        )
      }
      {
        const label = json.timedOut ? '等待已超时' : '等待已结束'
        return makeDetailList([{ title: '等待结果', badge: { label, tone: 'neutral' }, fields: [] }], label)
      }
    case 'list_subagent_models': {
      const items = text
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const split = line.indexOf(' — ')
          return split < 0
            ? { description: line, fields: [] }
            : { title: line.slice(0, split), description: line.slice(split + 3), fields: [] }
        })
      return makeDetailList(items, '可用模型')
    }
    default:
      return null
  }
}

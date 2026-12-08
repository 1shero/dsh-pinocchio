// Process-group category and title derivation, ported from the native Chat
// view (wave 7 research: docs/wiki/ai-parallel/wave7/native-rendering.md §2.5,
// §5.1). This module is pure: it never touches React, the DOM or Host state.
//
// The plugin already has its own process/tool-group rows. This layer answers
// three questions the renderer used to answer with a generic "处理过程 · N 步":
//   - which categories did the group actually work in (read/commands/edit/...);
//   - what one-line title should the header show while running vs once closed;
//   - how long must a running title stay stable before it may change (150ms).
//
// The category names and Chinese labels mirror the documented native table so
// the plugin transcript reads the same as the host transcript. No native
// settings are read: the live title always uses the "standard" form (label +
// ` · ` + live detail), and closed titles never show counts.
import { toolArguments } from './rows.js'

/** Native `PROCESS_TITLE_MINIMUM_MS`. */
export const PROCESS_TITLE_MINIMUM_MS = 150

/** One-line live detail cap, matching the native 160-character limit. */
const LIVE_DETAIL_MAX_CHARS = 160

const CATEGORY_LABELS = Object.freeze({
  thinking: Object.freeze({ running: '正在分析请求', done: '已完成分析', prepare: '准备调用工具' }),
  read: Object.freeze({ running: '正在读取文件', done: '已读取文件', prepare: '准备读取文件' }),
  readImage: Object.freeze({ running: '正在读取图片', done: '已读取图片', prepare: '准备读取图片' }),
  search: Object.freeze({ running: '正在搜索代码', done: '已搜索代码', prepare: '准备搜索代码' }),
  write: Object.freeze({ running: '正在写入文件', done: '已写入文件', prepare: '准备写入文件' }),
  edit: Object.freeze({ running: '正在编辑文件', done: '修改了文件', prepare: '准备编辑文件' }),
  commands: Object.freeze({ running: '正在运行命令', done: '执行了命令', prepare: '准备运行命令' }),
  code: Object.freeze({ running: '正在运行代码', done: '运行了代码', prepare: '准备运行代码' }),
  webSearch: Object.freeze({ running: '正在搜索网页', done: '已搜索网页', prepare: '准备搜索网页' }),
  webFetch: Object.freeze({ running: '正在访问网页', done: '已访问网页', prepare: '准备访问网页' }),
  subagents: Object.freeze({ running: '正在协调子智能体', done: '已协调子智能体', prepare: '准备协调子智能体' }),
  plan: Object.freeze({ running: '正在更新计划', done: '更新了计划', prepare: '准备更新计划' }),
  questions: Object.freeze({ running: '等待你的操作', done: '向用户提出了问题', prepare: '准备提问' }),
  tools: Object.freeze({ running: '正在调用工具', done: '已调用工具', prepare: '准备调用工具' }),
  context: Object.freeze({ running: '正在分析请求', done: '已注入上下文', prepare: '准备调用工具' }),
})

const DETAIL_KEYS = Object.freeze([
  'title',
  'description',
  'objective',
  'task',
  'task_name',
  'name',
  'question',
  'questions',
  'prompt',
  'message',
  'command',
  'cmd',
  'queries',
  'query',
  'pattern',
  'url',
  'uri',
  'file_path',
  'path',
  'target',
  'action',
  'status',
])

/**
 * Port of the native `activity(name)` table. Matching is exact and
 * case-sensitive; the first matching rule wins, so `_inspect` beats
 * `terminal_`/`subagent_`, and namespaced names like `functions.read` stay
 * `tools` instead of being inferred from their suffix.
 *
 * @param {unknown} name Recorded tool name.
 * @returns {string} One of the category keys above.
 */
export function processCategory(name) {
  const value = typeof name === 'string' ? name : ''
  if (value === 'read') return 'read'
  if (value === 'read_image') return 'readImage'
  if (value === 'grep' || value === 'glob' || value.endsWith('_inspect')) return 'search'
  if (value === 'write') return 'write'
  if (value === 'edit' || value === 'apply_patch') return 'edit'
  if (
    value === 'bash' ||
    value === 'pwsh' ||
    value === 'exec_command' ||
    value === 'write_stdin' ||
    value.startsWith('terminal_')
  )
    return 'commands'
  if (value === 'run_code') return 'code'
  if (value === 'web_search') return 'webSearch'
  if (value === 'web_fetch') return 'webFetch'
  if (value === 'subagent' || value.startsWith('subagent_')) return 'subagents'
  if (value === 'todo_write' || value === 'create_goal' || value === 'update_goal' || value === 'get_goal')
    return 'plan'
  if (value === 'ask_user_question' || value === 'request_user_input') return 'questions'
  return 'tools'
}

function isRunningTool(row) {
  return Boolean(row) && row.kind === 'tool' && row.status !== 'ok' && row.status !== 'error'
}

function normalizeDetail(text) {
  const normalized = String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (normalized.length <= LIVE_DETAIL_MAX_CHARS) return normalized
  return normalized.slice(0, LIVE_DETAIL_MAX_CHARS - 1).trimEnd() + '…'
}

function detailOfValue(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value.join(', ')
  return ''
}

function questionDetail(value) {
  if (!Array.isArray(value)) return ''
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const detail = detailOfValue(item.question)
    if (detail.trim() !== '') return detail
  }
  return ''
}

function liveToolDetail(row) {
  const args = toolArguments(row)
  for (const key of DETAIL_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) continue
    const value = args[key]
    const detail = key === 'questions' ? questionDetail(value) : detailOfValue(value) || normalizeDetail(value)
    if (String(detail).trim() !== '') return normalizeDetail(detail)
  }
  // The arguments are already sealed once tool/call is recorded, so the tool
  // name is the same last-resort detail the native reader shows.
  return normalizeDetail(row && row.name)
}

function reasoningText(row) {
  const blocks = row && Array.isArray(row.blocks) ? row.blocks : []
  return blocks
    .filter((block) => block && block.type === 'reasoning')
    .map((block) => String(block.text || ''))
    .join('\n')
}

function latestReasoningDetail(assistants) {
  for (let index = assistants.length - 1; index >= 0; index -= 1) {
    const paragraphs = reasoningText(assistants[index]).split(/\r?\n[\t ]*\r?\n/)
    for (let paragraph = paragraphs.length - 1; paragraph >= 0; paragraph -= 1) {
      const detail = normalizeDetail(String(paragraphs[paragraph] || '').replace(/\*\*/g, ''))
      if (detail !== '') return detail
    }
  }
  return ''
}

function collect(rows, tools, assistants, contexts) {
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue
    if (row.kind === 'tool') {
      tools.push(row)
      continue
    }
    if (row.kind === 'assistant') {
      assistants.push(row)
      continue
    }
    if (row.kind === 'context') {
      contexts.push(row)
      continue
    }
    if (Array.isArray(row.rows)) collect(row.rows, tools, assistants, contexts)
  }
}

/**
 * Category counts and live evidence for one process group or tool group.
 *
 * `counts` is ranked by distinct call count (descending); ties keep the first
 * category appearance in member order. A call is deduplicated by callId/key,
 * so a tool row that is also exposed through a nested tool-group counts once.
 * The running tool is the latest one by `time` (falls back to member order),
 * matching the native "call start time" rule; when no tool is running the
 * detail comes from the latest non-empty reasoning paragraph.
 *
 * @param {Array<object>} rows Derived process members (tool-group rows allowed).
 * @returns {{ counts: Array<{ kind: string, count: number }>, running: string, detail: string, preparing: boolean }}
 */
export function processActivity(rows) {
  const tools = []
  const assistants = []
  const contexts = []
  collect(rows, tools, assistants, contexts)
  const counts = new Map()
  const seen = new Set()
  let running = ''
  let detail = ''
  let preparing = false
  let runningTime = -Infinity
  let order = 0
  for (const row of tools) {
    const id = String(row.callId || row.key || '')
    order += 1
    if (id && seen.has(id)) continue
    if (id) seen.add(id)
    const kind = processCategory(row.name)
    counts.set(kind, (counts.get(kind) || 0) + 1)
    if (!isRunningTool(row)) continue
    const time = Number.isFinite(Number(row.time)) && Number(row.time) > 0 ? Number(row.time) : order
    if (time >= runningTime) {
      runningTime = time
      running = kind
      detail = liveToolDetail(row)
      preparing = row.status === 'preparing' || row.name === ''
    }
  }
  if (running === '') detail = latestReasoningDetail(assistants)
  // Native `process-activity.ts`: a group whose members are ALL context rows reports
  // one `context` category (`已注入上下文`); context beside tools/reasoning adds no noise.
  if (tools.length === 0 && assistants.length === 0 && contexts.length > 0) {
    counts.set('context', contexts.length)
  }
  const ranked = Array.from(counts, ([kind, count]) => ({ kind, count }))
  // Array#sort is stable in supported runtimes, so insertion order breaks ties.
  ranked.sort((left, right) => right.count - left.count)
  return { counts: ranked, running, detail, preparing }
}

function label(kind, phase) {
  const entry = CATEGORY_LABELS[kind] || CATEGORY_LABELS.thinking
  return entry[phase]
}

/**
 * Compose the closed-group title from the top three ranked categories, using
 * the native Chinese composition rules: one label as-is, two labels joined
 * with `并` (dropping the second `已` when both share it), three joined with
 * `，`, and a trailing `等` when more than three categories exist.
 *
 * @param {{ counts: Array<{ kind: string, count: number }> }} summary Activity summary.
 * @returns {string} Closed header title without counts.
 */
export function processTitle(summary) {
  const counts = summary && Array.isArray(summary.counts) ? summary.counts : []
  const labels = counts.slice(0, 3).map((entry) => label(entry.kind, 'done'))
  if (labels.length === 0) return label('thinking', 'done')
  if (labels.length === 1) return labels[0]
  if (labels.length === 2) {
    const prefix = '已'
    const shared = labels[0].startsWith(prefix) && labels[1].startsWith(prefix)
    return labels[0] + '并' + (shared ? labels[1].slice(prefix.length) : labels[1])
  }
  const title = labels.join('，')
  return counts.length > 3 ? title + '等' : title
}

/**
 * Compose the running header title. The live category always wins over the
 * highest count; without a running tool the analysis label is used. The live
 * detail is appended in the standard form only, with the native ` · ` separator.
 *
 * @param {{ running: string, detail: string, preparing: boolean }} summary Activity summary.
 * @returns {string} Running header title.
 */
export function processLiveTitle(summary) {
  const active = summary || {}
  const kind = active.running || 'thinking'
  const phase = active.preparing === true ? 'prepare' : 'running'
  const base = label(kind, phase)
  const detail = typeof active.detail === 'string' ? active.detail.trim() : ''
  return detail === '' ? base : base + ' · ' + detail
}

/**
 * Decide the next stable running title. Native keeps a running header for at
 * least 150ms so a burst of tool categories does not flicker; completion is not
 * delayed (callers pass `active: false` and use the desired title directly).
 *
 * This is a pure step function: the caller owns the clock and timer.
 *
 * @param {string} displayed Title currently on screen.
 * @param {string} desired Newly derived title.
 * @param {number} displayedAt Monotonic timestamp when `displayed` was committed.
 * @param {number} now Current monotonic timestamp.
 * @param {number} [minimum] Minimum hold in ms (defaults to the native 150ms).
 * @returns {{ title: string, changed: boolean, waitMs: number, at: number }}
 */
export function planTitleChange(displayed, desired, displayedAt, now, minimum = PROCESS_TITLE_MINIMUM_MS) {
  const current = typeof displayed === 'string' ? displayed : ''
  const next = typeof desired === 'string' ? desired : ''
  const at = Number.isFinite(Number(displayedAt)) ? Number(displayedAt) : 0
  const clock = Number.isFinite(Number(now)) ? Number(now) : at
  if (current === '' || current === next)
    return { title: next, changed: current !== next, waitMs: 0, at: current === next ? at : clock }
  const hold = Number.isFinite(Number(minimum)) ? Math.max(0, Number(minimum)) : PROCESS_TITLE_MINIMUM_MS
  const elapsed = Math.max(0, clock - at)
  if (elapsed >= hold) return { title: next, changed: true, waitMs: 0, at: clock }
  return { title: current, changed: false, waitMs: hold - elapsed, at }
}

/**
 * Format an elapsed duration exactly like the native run clock: whole seconds,
 * minutes from 60s, hours from 60min, no leading zeros.
 *
 * @param {number} ms Elapsed milliseconds (negative clamps to zero).
 * @returns {string} e.g. `1秒`, `1分5秒`, `1小时0分0秒`; `''` when the input is
 *   not a finite number, so a caller never renders `NaN秒`.
 */
export function formatRunDuration(ms) {
  const elapsed = Number(ms)
  // A non-finite clock has no duration to show. Returning an empty string lets
  // the caller omit the whole `用时 …` fragment instead of printing `NaN秒`.
  if (!Number.isFinite(elapsed)) return ''
  const total = Math.max(0, Math.floor(elapsed / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const seconds = total % 60
  let text = ''
  if (hours > 0) text += hours + '小时'
  if (total >= 60) text += minutes + '分'
  return text + seconds + '秒'
}

/**
 * Native running-tail copy: `深度求索中` without a start time (the turn start
 * has not arrived yet) and `深度求索中，用时 {duration} ···` once it has.
 * The live clock never shows less than one second.
 *
 * @param {number} startTime Turn start timestamp in ms, or 0 when unknown.
 * @param {number} now Current wall-clock timestamp.
 * @returns {string} Running-tail label; an unknown clock omits the duration
 *   instead of rendering `用时 NaN秒`.
 */
export function runningTailLabel(startTime, now) {
  const start = Number(startTime)
  if (!Number.isFinite(start) || start <= 0) return '深度求索中'
  const elapsed = Number(now) - start
  if (!Number.isFinite(elapsed)) return '深度求索中'
  return '深度求索中，用时 ' + formatRunDuration(Math.max(1000, elapsed)) + ' ···'
}

/** Category label lookup for tests and diagnostics. */
export function processCategoryLabel(kind, phase = 'running') {
  return label(kind, phase === 'done' || phase === 'prepare' ? phase : 'running')
}

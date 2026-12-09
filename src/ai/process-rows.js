// Compact process rows for the M9.3 card view.
//
// The busy card used to render only the assistant's formal text, so an
// attempt that was thinking or running a tool kept showing `正在生成…`. The
// native AI panel renders one line per reasoning/tool row; this module folds
// the same wire shapes into display-only rows:
//
//   snapshot.assistantStream.activeAttempt.stream
//     `reasoning-chunks`, `tool-call-chunks`, `text-chunks` (and the replay
//     `chunk` variant);
//   `assistant-stream`
//     `reasoning-delta`, `text-delta`, `tool-call-delta`;
//   durable `event`
//     `tool/call` -> running tool row; `tool/result` -> state + one-line result;
//     `turn/start` -> clear; `assistant/message` / `assistant/attempt` /
//     `turn/end` -> settle.
//
// The action label and one-line summary come from the same native
// `reasoningPreview` / `toolRowModel` helpers the AI transcript uses, so the
// card does not invent a second vocabulary. Rows are presentation only:
// no Token or workspace statistic ever reads this state (M9.3 §7.6).
import { reasoningPreview, toolRowModel } from './native-rows.js'

/** Longest one-line process detail kept for the card. */
export const PROCESS_DETAIL_MAX = 80
/** Rows the card may render in total (process + answer). */
export const PROCESS_LINE_MAX = 3
/** Upper bound retained for one reasoning/text accumulator. */
export const PROCESS_SOURCE_MAX = 4000

export const REASONING_ICON = '✦'
export const TOOL_ICON = '▸'
export const REASONING_LABEL = '思考'
export const GENERIC_TOOL_LABEL = '工具调用'

function normalizeLine(value, max) {
  const text = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return ''
  const limit = Math.max(1, Number(max) || PROCESS_DETAIL_MAX)
  if (text.length <= limit) return text
  return text.slice(0, limit - 1).trimEnd() + '…'
}

function firstLine(value) {
  const text = value == null ? '' : String(value)
  const index = text.indexOf('\n')
  return (index >= 0 ? text.slice(0, index) : text).trim()
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (!block || typeof block !== 'object' || block.type !== 'text') continue
    if (typeof block.text === 'string' && block.text) out += block.text
  }
  return out
}

function append(state, key, orderKey, text) {
  if (typeof text !== 'string' || !text) return
  if (!state[orderKey]) state[orderKey] = ++state.order
  const next = state[key] + text
  state[key] = next.length > PROCESS_SOURCE_MAX ? next.slice(0, PROCESS_SOURCE_MAX) : next
}

/** New accumulator for one running attempt (reasoning + tools + answer). */
export function emptyAttempt() {
  return {
    order: 0,
    reasoning: '',
    reasoningOrder: 0,
    text: '',
    textOrder: 0,
    tools: [],
  }
}

function ensureState(state) {
  if (!state || typeof state !== 'object') return emptyAttempt()
  if (!Array.isArray(state.tools)) state.tools = []
  if (!Number.isFinite(Number(state.order))) state.order = 0
  if (typeof state.reasoning !== 'string') state.reasoning = ''
  if (typeof state.text !== 'string') state.text = ''
  if (!Number.isFinite(Number(state.reasoningOrder))) state.reasoningOrder = 0
  if (!Number.isFinite(Number(state.textOrder))) state.textOrder = 0
  return state
}

/** Clear every process row, including tools (used by `turn/start`). */
export function resetAttempt(state) {
  const target = ensureState(state)
  target.order = 0
  target.reasoning = ''
  target.reasoningOrder = 0
  target.text = ''
  target.textOrder = 0
  target.tools.length = 0
  return target
}

/** New model-call attempt: reasoning/answer restart, earlier tools stay visible. */
export function restartAttemptText(state) {
  const target = ensureState(state)
  target.reasoning = ''
  target.reasoningOrder = 0
  target.text = ''
  target.textOrder = 0
  return target
}

function findTool(state, callId) {
  if (!callId) return null
  for (const tool of state.tools) {
    if (tool.callId === callId) return tool
  }
  return null
}

export const PROCESS_TOOL_ARGS_MAX = 4000
export const PROCESS_TOOL_MAX = 64

function upsertTool(state, callId, patch) {
  const id = typeof callId === 'string' ? callId : String(callId == null ? '' : callId)
  let tool = findTool(state, id)
  if (!tool) {
    if (state.tools.length >= PROCESS_TOOL_MAX) {
      const doneIdx = state.tools.findIndex((t) => t && t.status && t.status !== 'running')
      state.tools.splice(doneIdx >= 0 ? doneIdx : 0, 1)
    }
    tool = {
      order: ++state.order,
      callId: id,
      name: '',
      arguments: '',
      status: 'running',
      result: '',
    }
    state.tools.push(tool)
  }
  if (patch && typeof patch.name === 'string' && patch.name) tool.name = patch.name
  if (patch && typeof patch.arguments === 'string') {
    const nextArgs = patch.append ? tool.arguments + patch.arguments : patch.arguments
    tool.arguments = nextArgs.length > PROCESS_TOOL_ARGS_MAX ? nextArgs.slice(0, PROCESS_TOOL_ARGS_MAX) : nextArgs
  }
  if (patch && typeof patch.status === 'string' && patch.status) tool.status = patch.status
  if (patch && typeof patch.result === 'string') tool.result = patch.result
  return tool
}

function applyChunk(state, chunk) {
  if (!chunk || typeof chunk !== 'object') return
  if (chunk.type === 'text-delta') {
    append(state, 'text', 'textOrder', chunk.text)
    return
  }
  if (chunk.type === 'reasoning-delta') {
    append(state, 'reasoning', 'reasoningOrder', chunk.text)
    return
  }
  if (chunk.type === 'tool-call-delta') {
    upsertTool(state, chunk.id, {
      name: chunk.name,
      arguments: typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : '',
      append: true,
    })
  }
}

/**
 * Fold the compact stream of a `session/follow` opening snapshot.
 *
 * Tool-call argument fragments are appended in wire order; repeated
 * `tool-call-chunks` records for the same `id` become one tool row, exactly
 * like the durable `tool/call` frame.
 */
export function parseCompactAttempt(stream) {
  const state = emptyAttempt()
  for (const record of Array.isArray(stream) ? stream : []) {
    if (!record || typeof record !== 'object') continue
    if (record.type === 'reasoning-chunks' && Array.isArray(record.texts)) {
      for (const text of record.texts) append(state, 'reasoning', 'reasoningOrder', text)
      continue
    }
    if (record.type === 'text-chunks' && Array.isArray(record.texts)) {
      for (const text of record.texts) append(state, 'text', 'textOrder', text)
      continue
    }
    if (record.type === 'tool-call-chunks') {
      const args = Array.isArray(record.args) ? record.args.join('') : ''
      upsertTool(state, record.id, { name: record.name, arguments: args, append: true })
      continue
    }
    if (record.type === 'chunk') applyChunk(state, record.chunk)
  }
  return state
}

/** Fold an `assistant-stream` frame (`start` / `chunk`); `end` settles outside. */
export function applyStreamFrame(state, frame) {
  const target = ensureState(state)
  if (!frame || typeof frame !== 'object') return target
  if (frame.type === 'start') return restartAttemptText(target)
  if (frame.type === 'chunk') applyChunk(target, frame.chunk)
  return target
}

/**
 * Renderable `assistant-stream` chunk types. An unknown chunk type is not a
 * delta this layer folds, so both consumers must ignore it instead of calling
 * `applyStreamFrame`.
 */
const LIVE_CHUNK_TYPES = Object.freeze(['text-delta', 'reasoning-delta', 'tool-call-delta'])

/**
 * Classify one `session/follow` frame so the card's live channel and the Host
 * preview pump branch on the same wire vocabulary. The two sides keep
 * different retention rules (the Host has TTL/`updatedAt` and an answer
 * prefix), but they must agree on what a frame *is*; that decision lives here
 * once instead of being re-derived next to each effect.
 *
 * Frames come straight off the transport, so this never throws: any malformed
 * or unknown frame is `ignore`. The returned shape is stable per kind:
 * - `snapshot`      opening baseline, read by the side's snapshot fold;
 * - `event`         durable turn event; `event` is `frame.event || frame`
 *                   because a driver may hand in the bare event;
 * - `stream-start`  `assistant-stream` `start` (new attempt);
 * - `stream-chunk`  one renderable delta. `processChanged` is false only for
 *                   `text-delta`, which updates the answer without re-reading
 *                   the process rows;
 * - `stream-end`    `assistant-stream` `end` (settles the turn);
 * - `ignore`        anything these layers do not fold.
 *
 * @param {unknown} frame
 * @returns {{kind:'snapshot'}|{kind:'event', event:object}|{kind:'stream-start'}
 *   |{kind:'stream-chunk', chunkType:string, processChanged:boolean}
 *   |{kind:'stream-end'}|{kind:'ignore'}}
 */
export function classifyLiveFrame(frame) {
  if (!frame || typeof frame !== 'object') return { kind: 'ignore' }
  if (frame.type === 'snapshot') return { kind: 'snapshot' }
  if (frame.type === 'event') return { kind: 'event', event: frame.event || frame }
  if (frame.type !== 'assistant-stream') return { kind: 'ignore' }
  const stream = frame.frame
  if (!stream || typeof stream !== 'object') return { kind: 'ignore' }
  if (stream.type === 'start') return { kind: 'stream-start' }
  if (stream.type === 'end') return { kind: 'stream-end' }
  if (stream.type !== 'chunk') return { kind: 'ignore' }
  const chunk = stream.chunk
  const chunkType = chunk && typeof chunk === 'object' ? chunk.type : undefined
  if (!LIVE_CHUNK_TYPES.includes(chunkType)) return { kind: 'ignore' }
  return {
    kind: 'stream-chunk',
    chunkType,
    processChanged: chunkType !== 'text-delta',
  }
}

/**
 * Rebuild the current attempt from the events carried by a `session/follow`
 * opening snapshot. `activeAttempt` is null while a tool is running (the model
 * is between attempts), but the snapshot records still contain the latest
 * assistant step's compact stream and the following tool/call event. Replaying
 * those records is what lets a supervisor opened during a long tool call show
 * `▸ 运行命令 · …` instead of staying on `正在生成…`.
 */
export function replayAttemptRecords(records) {
  const events = []
  for (const record of Array.isArray(records) ? records : []) {
    const event = record && record.event ? record.event : record
    if (event && typeof event === 'object' && event.type) events.push(event)
  }
  let start = 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].type === 'turn/start') {
      start = index
      break
    }
  }
  const recent = events.slice(start)
  let base = -1
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const event = recent[index]
    if (
      (event.type === 'assistant/message' || event.type === 'assistant/attempt') &&
      event.data &&
      Array.isArray(event.data.stream)
    ) {
      base = index
      break
    }
  }
  const state = base >= 0 ? parseCompactAttempt(recent[base].data.stream) : emptyAttempt()
  for (let index = base + 1; index < recent.length; index += 1) {
    applyProcessEvent(state, recent[index])
  }
  return state
}

/**
 * Fold one durable turn event.
 *
 * Returns the action the live channel must take:
 *   - `clear`  reset the accumulator (`turn/start`);
 *   - `update` rows changed (`tool/call`, `tool/result`), no settlement yet;
 *   - `settle` the attempt ended (`assistant/message`, `assistant/attempt`,
 *              `turn/end`); `text` is the accumulated answer fallback;
 *   - `none`   an event this layer does not render.
 */
export function applyProcessEvent(state, event) {
  const target = ensureState(state)
  if (!event || typeof event !== 'object') return { action: 'none' }
  const data = event.data && typeof event.data === 'object' ? event.data : {}
  if (event.type === 'turn/start') {
    resetAttempt(target)
    return { action: 'clear' }
  }
  if (event.type === 'tool/call') {
    const callId = data.callId == null ? '' : String(data.callId)
    // A call without an id can never be matched by its later tool/result, so it
    // would leave a permanently running row (and two anonymous calls would
    // leave two). The conversation reducer drops these too; keep both layers
    // consistent and let the next identified call own the display row.
    if (!callId) return { action: 'none' }
    upsertTool(target, callId, {
      name: typeof data.name === 'string' ? data.name : '',
      arguments: typeof data.arguments === 'string' ? data.arguments : '',
    })
    return { action: 'update' }
  }
  if (event.type === 'tool/result') {
    const message = data.message && typeof data.message === 'object' ? data.message : {}
    const callId = message.toolCallId || data.callId || message.callId || ''
    const content =
      message.content !== undefined ? message.content : data.content !== undefined ? data.content : data.result
    upsertTool(target, callId, {
      status: message.isError === true || Boolean(data.error) ? 'error' : 'ok',
      result: firstLine(contentText(content)),
    })
    return { action: 'update' }
  }
  if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
    // A model step can end with a tool call; the following tool/call and the
    // next step are still part of this turn. Keep the process rows visible so
    // the card does not fall back to 「正在生成…」 between steps.
    return { action: 'update', text: target.text }
  }
  if (event.type === 'turn/end') {
    return { action: 'settle', text: target.text }
  }
  return { action: 'none' }
}

/**
 * Last-resort one-line detail from a tool's arguments. `toolRowModel` already
 * knows the path/command/query for the native tool names; this only covers an
 * anonymous (`name` missing) or still-partial call so the line is not blank.
 * It never invents a new action label.
 */
function argumentDetail(tool) {
  const raw = typeof tool.arguments === 'string' ? tool.arguments.trim() : ''
  if (!raw) return ''
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    /* partial streaming JSON: the raw fragment is the only detail available */
    return raw
  }
  // A complete but empty/fieldless object (`{}`, `{"path":""}`, an array or a
  // scalar) has no meaningful detail; rendering its JSON would show `{}` on the
  // card. Only the documented summary fields are detail evidence.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ''
  for (const key of ['command', 'path', 'file_path', 'pattern', 'query', 'url', 'prompt', 'description']) {
    const value = parsed[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return ''
}

/**
 * Display-only process rows, oldest first: one reasoning line and one line per
 * tool call. `label`/`state` come from the native row model; `detail` is the
 * first meaningful line capped at `PROCESS_DETAIL_MAX`. The formal answer is
 * not a process row (see `attemptAnswer`).
 */
export function attemptProcessRows(state) {
  const source = ensureState(state)
  const entries = []
  if (source.reasoning && source.reasoningOrder) {
    entries.push({ order: source.reasoningOrder, reasoning: source.reasoning })
  }
  for (const tool of source.tools) {
    entries.push({ order: tool.order, tool })
  }
  entries.sort((left, right) => left.order - right.order)
  return entries.map((entry) => {
    if (entry.reasoning) {
      return {
        kind: 'reasoning',
        label: REASONING_LABEL,
        // Native running preview = latest completed paragraph. A single
        // still-growing paragraph has no native preview yet, so fall back to
        // its first line: the card is a one-line peek, not a disclosure.
        detail: normalizeLine(
          reasoningPreview(entry.reasoning, { running: true }) || reasoningPreview(entry.reasoning, { running: false }),
          PROCESS_DETAIL_MAX,
        ),
        state: 'running',
      }
    }
    const tool = entry.tool
    const model = toolRowModel({
      name: tool.name,
      arguments: tool.arguments,
      status: tool.status,
      result: tool.result,
    })
    return {
      kind: 'tool',
      label: model.action || GENERIC_TOOL_LABEL,
      detail: normalizeLine(model.summary || argumentDetail(tool) || firstLine(tool.result), PROCESS_DETAIL_MAX),
      state: model.state || 'running',
    }
  })
}

/** Accumulated formal answer of the attempt (the card renders its start). */
export function attemptAnswer(state) {
  return ensureState(state).text
}

/** True when the attempt has any reasoning, tool or answer content. */
export function attemptHasContent(state) {
  const source = ensureState(state)
  return Boolean(source.reasoning || source.text || source.tools.length > 0)
}

/**
 * Classify a tool name into M9.4 LED categories:
 * - `'code'`: code/command execution (`code`, `bash`, `pwsh`, `shell`, `terminal`)
 * - `'tool'`: all other tools (read/write/edit/search/custom)
 */
export function classifyToolCategory(toolName) {
  const model = toolRowModel({ name: String(toolName || '') })
  return model.variant === 'code' || model.variant === 'bash' ? 'code' : 'tool'
}

/**
 * Derive the current live activity of an in-flight attempt purely from its
 * accumulated reasoning, tool rows and answer text.
 *
 * Priority:
 *   1. Newest running/preparing tool -> `'code'` (bash/pwsh/code) or `'tool'`
 *   2. Answer text newer than reasoning (or no reasoning) -> `'output'`
 *   3. Reasoning present -> `'thinking'`
 *   4. Settled error tool with no newer activity -> `lastError: true`
 */
export function attemptActivity(state) {
  const source = ensureState(state)
  let runningTool = null
  let latestTool = null
  for (const tool of source.tools) {
    if (!tool || typeof tool !== 'object') continue
    if (!latestTool || tool.order >= latestTool.order) latestTool = tool
    if (tool.status === 'running' || tool.status === 'preparing') {
      if (!runningTool || tool.order >= runningTool.order) runningTool = tool
    }
  }
  if (runningTool) {
    const model = toolRowModel({
      name: runningTool.name,
      arguments: runningTool.arguments,
      status: runningTool.status,
      result: runningTool.result,
    })
    const kind = model.variant === 'code' || model.variant === 'bash' ? 'code' : 'tool'
    const detail = normalizeLine(
      model.summary || argumentDetail(runningTool) || firstLine(runningTool.result),
      PROCESS_DETAIL_MAX,
    )
    return {
      kind,
      callId: runningTool.callId || (runningTool.order ? 'order-' + runningTool.order : ''),
      toolName: runningTool.name || '',
      toolVariant: model.variant || 'others',
      action: model.action || GENERIC_TOOL_LABEL,
      detail,
      lastError: false,
    }
  }
  const hasText = Boolean(source.text && source.textOrder)
  const hasReasoning = Boolean(source.reasoning && source.reasoningOrder)
  const lastToolOrder = latestTool ? Number(latestTool.order) || 0 : 0
  const lastToolErrored = Boolean(latestTool && latestTool.status === 'error')
  if (hasText && (!hasReasoning || source.textOrder >= source.reasoningOrder)) {
    return {
      kind: 'output',
      callId: '',
      toolName: '',
      toolVariant: '',
      action: '正在输出',
      detail: normalizeLine(firstLine(source.text), PROCESS_DETAIL_MAX),
      lastError: false,
    }
  }
  if (hasReasoning) {
    return {
      kind: 'thinking',
      callId: '',
      toolName: '',
      toolVariant: '',
      action: REASONING_LABEL,
      detail: normalizeLine(
        reasoningPreview(source.reasoning, { running: true }) || reasoningPreview(source.reasoning, { running: false }),
        PROCESS_DETAIL_MAX,
      ),
      lastError: false,
    }
  }
  if (lastToolErrored && lastToolOrder > 0) {
    return {
      kind: 'error',
      callId: '',
      toolName: latestTool.name || '',
      toolVariant: '',
      action: '执行失败',
      detail: normalizeLine(firstLine(latestTool.result), PROCESS_DETAIL_MAX),
      lastError: true,
    }
  }
  return {
    kind: null,
    callId: '',
    toolName: '',
    toolVariant: '',
    action: '',
    detail: '',
    lastError: false,
  }
}

/**
 * One native-style line: `✦ 思考 · …` for reasoning and `▸ 运行命令 · …` for a
 * tool. A missing detail keeps the label only; the card never shows full
 * reasoning or tool output.
 */
export function formatProcessLine(row) {
  const source = row && typeof row === 'object' ? row : {}
  const reasoning = source.kind === 'reasoning'
  const icon = reasoning ? REASONING_ICON : TOOL_ICON
  const label = String(source.label || (reasoning ? REASONING_LABEL : GENERIC_TOOL_LABEL))
  const detail = typeof source.detail === 'string' ? source.detail.trim() : ''
  return icon + ' ' + label + (detail ? ' · ' + detail : '')
}

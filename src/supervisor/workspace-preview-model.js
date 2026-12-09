/**
 * Pure domain & presentation model for the M9.4 workspace preview panel.
 *
 * Zero DOM, zero React, zero RPC, zero module-level mutable state. Every rule
 * (multi-level nested subagent DFS ordering, 7-state skeuomorphic LED state
 * machine with fast/pulse/solid blink semantics, workspace-scoped auto-summary
 * + per-session manual badge resolution, live stream priority scheduling, and
 * flattened recent-file relative path display) is directly unit-testable in Node.
 */
import { clampPreviewMaxLiveStreams } from '../core/settings-schema.js'
import { formatProcessLine } from '../ai/process-rows.js'
import {
  CARD_AI_FALLBACK,
  CARD_USER_FALLBACK,
  assistantPreviewLines,
  isSubagentSession,
  sessionPinRank,
} from './workspace-manager-model.js'
import {
  CARD_SUMMARY_BADGES,
  CARD_SUMMARY_ORIGINAL_TRUNCATE_AT,
  CARD_SUMMARY_SHORT_LIMIT,
} from './workspace-manager-summary.js'
import { formatRelativeTime } from './workspace-manager-format.js'

const MAX_SUBAGENT_DEPTH = 6

export const CARD_USER_HYDRATING = '正在加载指令…'
export const CARD_AI_HYDRATING = '正在加载回复…'
export const PREVIEW_CARD_WIDTH = 280
export const PREVIEW_CARD_GAP = 8
export const PREVIEW_CARD_WINDOW_THRESHOLD = 8

/**
 * 7-state hardware LED specification (+ busy fallback when live detail has not
 * arrived or the session is outside the concurrent live-stream ceiling).
 *
 * Blink semantics:
 *   - `fast`  (~0.167s / 6Hz snap ON/OFF): active token generation (`thinking`, `output`)
 *   - `pulse` (single ON/OFF snap flash on each new tool/code call, then steady ON): `tool`, `code`
 *   - `solid` (steady): waiting / running / terminal states (`pending`, `running`, `idle`, `error`)
 */
export const SUBAGENT_LED_SPECS = Object.freeze({
  thinking: Object.freeze({ state: 'thinking', blink: 'fast', label: '正在思考' }),
  output: Object.freeze({ state: 'output', blink: 'fast', label: '正在输出' }),
  tool: Object.freeze({ state: 'tool', blink: 'pulse', label: '调用工具' }),
  code: Object.freeze({ state: 'code', blink: 'pulse', label: '执行代码' }),
  pending: Object.freeze({ state: 'pending', blink: 'solid', label: '等待审批/提问' }),
  running: Object.freeze({ state: 'running', blink: 'solid', label: '运行中' }),
  idle: Object.freeze({ state: 'idle', blink: 'solid', label: '已完成' }),
  error: Object.freeze({ state: 'error', blink: 'solid', label: '执行失败' }),
})

function sessionUpdatedAt(session) {
  const value = Number(session && session.updatedAt)
  return Number.isFinite(value) ? value : 0
}

function compareByUpdatedDesc(left, right) {
  const diff = sessionUpdatedAt(right) - sessionUpdatedAt(left)
  if (diff !== 0) return diff
  return String((left && left.id) || '').localeCompare(String((right && right.id) || ''))
}

function sessionDisplayTitle(session, fallback) {
  const title = session && typeof session.title === 'string' ? session.title.trim() : ''
  return title || fallback || '未命名会话'
}

function sessionNodeTitleInfo(session, subagent) {
  const label =
    subagent && session && typeof session.subagentLabel === 'string' && session.subagentLabel.trim()
      ? session.subagentLabel.trim()
      : null
  const name =
    subagent && session && typeof session.subagentName === 'string' && session.subagentName.trim()
      ? session.subagentName.trim()
      : null
  const title = subagent
    ? label || name || sessionDisplayTitle(session, '未命名子智能体')
    : sessionDisplayTitle(session, '未命名会话')
  return { title, label, name }
}

/** Whether an ordinary preview session is pinned under the active `pinnedIds` (or Host row flag). */
export function isPreviewSessionPinned(session, pinnedIds) {
  return sessionPinRank(session, pinnedIds) !== null
}

/** Split workspace preview sessions into ordinary parent sessions (pinned first) and subagents. */
export function partitionPreviewSessions(sessions, pinnedIds) {
  const parents = []
  const subagents = []
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session || !session.id) continue
    if (isSubagentSession(session)) subagents.push(session)
    else parents.push(session)
  }
  parents.sort((left, right) => {
    const leftPin = sessionPinRank(left, pinnedIds)
    const rightPin = sessionPinRank(right, pinnedIds)
    if (leftPin !== null && rightPin !== null && leftPin !== rightPin) return leftPin - rightPin
    if (leftPin !== null && rightPin === null) return -1
    if (leftPin === null && rightPin !== null) return 1
    return compareByUpdatedDesc(left, right)
  })
  subagents.sort(compareByUpdatedDesc)
  return { parents, subagents }
}

/**
 * Build the flat DFS-ordered list of multi-level nested subagents.
 *
 * A subagent may spawn its own child subagents (L2, L3, …). Every returned node
 * records:
 *   - `depth`: 1 for direct child of an ordinary parent session, 2+ for nested
 *     subagents whose immediate parent is another subagent;
 *   - `rootSessionId` / `rootSessionTitle`: top-level ordinary session (or
 *     orphan root) used when filtering by an upper-pane parent session card;
 *   - `parentId` / `parentTitle` / `parentIsSubagent`: immediate parent
 *     (crucially, another subagent for L2+);
 *   - `lineage`: full ancestor breadcrumb from root down to this node;
 *   - `descendantCount`: number of nested children beneath this subagent.
 */
export function buildSubagentTree(sessions, filterRootSessionId = null) {
  const list = (Array.isArray(sessions) ? sessions : []).filter((item) => item && item.id)
  if (list.length === 0) return []
  const byId = new Map()
  for (const session of list) byId.set(String(session.id), session)

  const childrenByParent = new Map()
  for (const session of list) {
    if (!isSubagentSession(session)) continue
    const id = String(session.id)
    const parentId = session.parentSessionId ? String(session.parentSessionId) : ''
    if (!parentId || parentId === id || !byId.has(parentId)) continue
    let bucket = childrenByParent.get(parentId)
    if (!bucket) {
      bucket = []
      childrenByParent.set(parentId, bucket)
    }
    bucket.push(session)
  }
  for (const bucket of childrenByParent.values()) bucket.sort(compareByUpdatedDesc)

  const roots = []
  const ordinary = list.filter((session) => !isSubagentSession(session)).sort(compareByUpdatedDesc)
  const orphans = list
    .filter((session) => {
      if (!isSubagentSession(session)) return false
      const parentId = session.parentSessionId ? String(session.parentSessionId) : ''
      return !parentId || parentId === String(session.id) || !byId.has(parentId)
    })
    .sort(compareByUpdatedDesc)
  for (const session of ordinary) roots.push(session)
  for (const session of orphans) roots.push(session)

  const nodes = []
  const visited = new Set()

  function countDescendants(sessionId, seenSet, depth) {
    if (depth > MAX_SUBAGENT_DEPTH) return 0
    let total = 0
    for (const child of childrenByParent.get(sessionId) || []) {
      const childId = String(child.id)
      if (seenSet.has(childId)) continue
      seenSet.add(childId)
      if (isSubagentSession(child)) total += 1
      total += countDescendants(childId, seenSet, depth + 1)
    }
    return total
  }

  function walk(session, depth, rootSession, parentSession, lineage) {
    const id = String(session.id)
    if (visited.has(id) || depth > MAX_SUBAGENT_DEPTH) return
    visited.add(id)
    const subagent = isSubagentSession(session)
    const titleInfo = sessionNodeTitleInfo(session, subagent)
    const title = titleInfo.title
    const nextLineage = lineage.concat([{ id, title, isSubagent: subagent }])

    if (subagent) {
      const parentIsSubagent = Boolean(parentSession && isSubagentSession(parentSession))
      const parentTitle = parentSession ? sessionNodeTitleInfo(parentSession, parentIsSubagent).title : null
      const rootId = rootSession ? String(rootSession.id) : id
      const rootTitle = rootSession ? sessionDisplayTitle(rootSession, '未命名会话') : title
      const effectiveDepth = Math.max(1, depth)
      nodes.push({
        id,
        session,
        title,
        label: titleInfo.label,
        name: titleInfo.name,
        depth: effectiveDepth,
        rootSessionId: rootId,
        rootSessionTitle: rootTitle,
        parentId: parentSession
          ? String(parentSession.id)
          : session.parentSessionId
            ? String(session.parentSessionId)
            : null,
        parentTitle,
        parentIsSubagent,
        lineage: nextLineage,
        descendantCount: countDescendants(id, new Set([id]), effectiveDepth),
      })
    }

    for (const child of childrenByParent.get(id) || []) {
      walk(child, subagent ? depth + 1 : 1, rootSession || session, session, nextLineage)
    }
  }

  for (const root of roots) {
    const subagent = isSubagentSession(root)
    walk(root, subagent ? 1 : 0, subagent ? null : root, null, [])
  }
  // Cycle fallback: render any unreachable cyclic subagent once so nothing disappears.
  for (const session of list.slice().sort(compareByUpdatedDesc)) {
    const id = String(session.id)
    if (visited.has(id)) continue
    const subagent = isSubagentSession(session)
    walk(session, subagent ? 1 : 0, subagent ? null : session, null, [])
  }

  const filterId =
    filterRootSessionId === null || filterRootSessionId === undefined ? '' : String(filterRootSessionId).trim()
  if (!filterId) return nodes
  return nodes.filter((node) => node.rootSessionId === filterId)
}

/**
 * Format the immediate parent badge shown on Wide List rows and the 300ms
 * Popover header, explicitly distinguishing L2+ subagents whose parent is
 * another subagent.
 */
export function formatSubagentParentLabel(node) {
  if (!node || typeof node !== 'object') return { short: '', full: '' }
  const chain = Array.isArray(node.lineage) ? node.lineage.map((step) => step.title).join(' ▸ ') : node.title || ''
  if (node.parentIsSubagent && node.parentTitle) {
    return {
      short: `L${node.depth} · ↳ ${node.parentTitle}`,
      full: chain || `L${node.depth} · ${node.parentTitle}`,
    }
  }
  if (node.parentTitle) {
    return {
      short: `父会话: ${node.parentTitle}`,
      full: chain || node.parentTitle,
    }
  }
  return { short: '独立子智能体', full: chain || node.title || '' }
}

function isProcessRow(row) {
  return Boolean(row) && (row.kind === 'reasoning' || row.kind === 'tool')
}

function liveTimestamp(live) {
  if (!live || typeof live !== 'object') return 0
  const value = Number(live.updatedAt)
  return Number.isFinite(value) ? value : 0
}

/**
 * Effective live text/process/activity for one session or subagent in the
 * preview pane. Mirrors `cardLiveContent`: local follow wins over Host warm
 * pump, and a settled local turn stays until a newer Host attempt arrives.
 */
export function previewSessionLiveContent(session, options) {
  const settings = options && typeof options === 'object' ? options : {}
  const busy = Boolean(session && session.status && session.status.busy === true)
  const localLive = settings.localLive && typeof settings.localLive === 'object' ? settings.localLive : null
  const cachedProcess = Array.isArray(settings.cachedProcess) ? settings.cachedProcess : []
  const hostLive =
    busy &&
    session &&
    session.live &&
    typeof session.live === 'object' &&
    String(session.live.sessionId || '') === String(session.id || '')
      ? session.live
      : null
  const committed = (session && (session.latestAssistantText || session.latestAssistantLine)) || ''
  const localDone = Boolean(localLive && localLive.state === 'done')
  const localAt = liveTimestamp(localLive)
  const hostAt = liveTimestamp(hostLive)
  const hostIsNewer = Boolean(hostLive) && localAt > 0 && hostAt > localAt

  if (localDone && committed && !hostIsNewer) {
    return {
      text: String(committed),
      process: [],
      activity: null,
      lastError: Boolean((session && session.lastError) || (localLive && localLive.lastError)),
      live: false,
    }
  }

  const localText =
    localLive && localLive.text
      ? localLive.state === 'done'
        ? committed
          ? ''
          : String(localLive.text)
        : localLive.state === 'streaming' || localLive.state === 'polling'
          ? String(localLive.text)
          : ''
      : ''
  const localProcess =
    localLive &&
    Array.isArray(localLive.process) &&
    (localLive.state === 'streaming' || localLive.state === 'polling' || localLive.state === 'waiting')
      ? localLive.process.filter(isProcessRow)
      : []
  const hostProcess = hostLive && Array.isArray(hostLive.process) ? hostLive.process.filter(isProcessRow) : []
  const ownsLocal = Boolean(localText) || localProcess.length > 0 || cachedProcess.some(isProcessRow)

  let text = ownsLocal ? localText : hostLive && hostLive.text ? String(hostLive.text) : ''
  let process = []
  if (busy) {
    if (localProcess.length > 0) process = localProcess
    else if (!ownsLocal && hostProcess.length > 0) process = hostProcess
    else process = cachedProcess.filter(isProcessRow)
    if (hostLive && process.length === 0 && !String(text).trim()) {
      text = String(hostLive.text || '')
      if (hostProcess.length > 0) process = hostProcess
    }
  }
  const activity = busy && localLive && localLive.activity ? localLive.activity : null
  const lastError = Boolean(
    (session && session.lastError === true) ||
    (localLive && localLive.lastError === true) ||
    (activity && activity.lastError === true),
  )
  return {
    text: String(text || ''),
    process,
    activity,
    lastError,
    live: Boolean(busy && (text || process.length > 0 || activity)),
  }
}

/**
 * Classify a subagent's 7-state skeuomorphic vertical capsule LED from its
 * durable session status plus live `session/follow` stream activity.
 */
export function classifySubagentLed(session, liveEntry) {
  const status = session && session.status && typeof session.status === 'object' ? session.status : {}
  const busy = status.busy === true
  const pending = status.pending === true
  const live = liveEntry && typeof liveEntry === 'object' ? liveEntry : null
  const activity = live && live.activity && typeof live.activity === 'object' ? live.activity : null
  const lastError = Boolean(
    (session && session.lastError === true) ||
    (live && live.lastError === true) ||
    (activity && activity.lastError === true),
  )

  if (pending) {
    return Object.assign({}, SUBAGENT_LED_SPECS.pending, {
      detail: '等待审批或提问',
      pulseKey: null,
    })
  }
  if (!busy) {
    if (lastError) {
      return Object.assign({}, SUBAGENT_LED_SPECS.error, {
        detail: (activity && activity.detail) || '执行出错',
        pulseKey: null,
      })
    }
    return Object.assign({}, SUBAGENT_LED_SPECS.idle, {
      detail: '已完成',
      pulseKey: null,
    })
  }

  // Busy: inspect fine-grained live activity first.
  const kind = activity && typeof activity.kind === 'string' ? activity.kind : null
  if (kind === 'code' || kind === 'tool') {
    const callKey = activity.callId ? String(activity.callId).trim() : ''
    const pulseKey = `${kind}:${callKey || `${activity.toolName || activity.action || ''}|${activity.detail || ''}`}`
    const fallbackAction = kind === 'code' ? '执行代码' : '调用工具'
    return Object.assign({}, SUBAGENT_LED_SPECS[kind], {
      detail: activity.detail
        ? `${activity.action || fallbackAction} · ${activity.detail}`
        : activity.action || fallbackAction,
      pulseKey,
    })
  }
  if (kind === 'output') {
    return Object.assign({}, SUBAGENT_LED_SPECS.output, {
      detail: activity.detail || '正在输出正文',
      pulseKey: null,
    })
  }
  if (kind === 'thinking') {
    return Object.assign({}, SUBAGENT_LED_SPECS.thinking, {
      detail: activity.detail ? `思考 · ${activity.detail}` : '思考中',
      pulseKey: null,
    })
  }

  // Secondary inference when Host live or raw process rows exist without `activity`.
  const processRows = (live && Array.isArray(live.process) ? live.process : []).concat(
    session && session.live && Array.isArray(session.live.process) ? session.live.process : [],
  )
  for (let index = processRows.length - 1; index >= 0; index -= 1) {
    const row = processRows[index]
    if (!row) continue
    if (row.kind === 'tool' && (row.state === 'running' || row.state === 'preparing')) {
      const label = String(row.label || '')
      const isCode = label === '运行命令' || label === '代码'
      const spec = isCode ? SUBAGENT_LED_SPECS.code : SUBAGENT_LED_SPECS.tool
      return Object.assign({}, spec, {
        detail: row.detail ? `${label || spec.label} · ${row.detail}` : label || spec.label,
        pulseKey: `${spec.state}:${label || spec.label}|${row.detail || ''}`,
      })
    }
  }
  const liveText = (live && live.text) || (session && session.live && session.live.text) || ''
  if (String(liveText).trim()) {
    return Object.assign({}, SUBAGENT_LED_SPECS.output, {
      detail: '正在输出正文',
      pulseKey: null,
    })
  }
  if (processRows.some((row) => row && row.kind === 'reasoning')) {
    return Object.assign({}, SUBAGENT_LED_SPECS.thinking, {
      detail: '思考中',
      pulseKey: null,
    })
  }

  // Fallback when busy is outside the concurrent stream limit or still connecting.
  return Object.assign({}, SUBAGENT_LED_SPECS.running, {
    detail: '运行中',
    pulseKey: null,
  })
}

/**
 * Build compact 3-line display rows for the Wide List subagent view, or full
 * scrollable lines for the 300ms Live Streaming Popover (never showing task
 * prompts/instructions).
 */
export function subagentOutputLines(session, liveEntry, cachedProcess, options) {
  const settings = options && typeof options === 'object' ? options : {}
  const maxLines = Number.isFinite(Number(settings.maxLines)) ? Math.max(1, Math.floor(Number(settings.maxLines))) : 0
  const busy = Boolean(session && session.status && session.status.busy === true)
  const content = previewSessionLiveContent(session, { localLive: liveEntry, cachedProcess })
  const committed = (session && (session.latestAssistantText || session.latestAssistantLine)) || ''

  let rows = []
  if (busy) {
    rows = assistantPreviewLines(content.process, content.text)
    if (rows.length === 0) {
      return {
        kind: 'waiting',
        lines: [{ kind: 'empty', text: '正在处理中…', state: 'waiting' }],
        rawText: '',
      }
    }
  } else {
    const answer = String(committed || content.text || '')
      .replace(/\r\n?/g, '\n')
      .trim()
    if (!answer) {
      return {
        kind: 'empty',
        lines: [{ kind: 'empty', text: '暂无输出', state: 'empty' }],
        rawText: '',
      }
    }
    rows = [{ kind: 'text', label: '', detail: '', state: 'ok', text: answer }]
  }

  if (maxLines > 0) {
    // Wide List (3 lines): keep the newest process rows + answer tail/head fit in 3 lines.
    const flat = []
    for (const row of rows) {
      if (row.kind === 'reasoning' || row.kind === 'tool') {
        flat.push({ kind: row.kind, text: row.text || formatProcessLine(row), state: row.state || 'running' })
      } else if (row.kind === 'text') {
        const textLines = String(row.text || '')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
        for (const line of textLines) flat.push({ kind: 'text', text: line, state: row.state || 'ok' })
      }
    }
    const sliced = busy ? flat.slice(-maxLines) : flat.slice(0, maxLines)
    return {
      kind: busy ? 'streaming' : 'assistant',
      lines: sliced.length > 0 ? sliced : [{ kind: 'empty', text: busy ? '正在处理中…' : '暂无输出', state: 'empty' }],
      rawText: rows.map((row) => row.text).join('\n'),
    }
  }

  return {
    kind: busy ? 'streaming' : 'assistant',
    lines: rows,
    rawText: rows.map((row) => row.text).join('\n'),
  }
}

/**
 * Build the display model for one upper-pane parent Session Card.
 */
export function previewSessionCardModel(session, options) {
  const settings = options && typeof options === 'object' ? options : {}
  const busy = Boolean(session && session.status && session.status.busy === true)
  const pending = Boolean(session && session.status && session.status.pending === true)
  const isHydrating = Boolean(!busy && session && session.hydrated === false)
  const content = previewSessionLiveContent(session, settings)
  const userText = session && session.latestUserText ? String(session.latestUserText).replace(/\r\n?/g, '\n') : ''
  const completedSource = session ? session.latestAssistantText || session.latestAssistantLine : null
  const completed = String(completedSource == null ? '' : completedSource).replace(/\r\n?/g, '\n')
  const streamed = String(content.text || '').replace(/\r\n?/g, '\n')
  const localDone = Boolean(settings.localLive && settings.localLive.state === 'done')

  const aiFallback = isHydrating ? CARD_AI_HYDRATING : CARD_AI_FALLBACK
  let assistantKind = 'empty'
  let assistantText = aiFallback
  let assistantLines = [{ kind: 'text', label: '', detail: '', state: 'empty', text: aiFallback }]

  if (busy) {
    const lines = assistantPreviewLines(content.process, streamed)
    if (lines.length > 0) {
      assistantKind = 'streaming'
      assistantLines = lines
      assistantText = lines.map((line) => line.text).join('\n')
    } else {
      assistantKind = 'empty'
      assistantText = ''
      assistantLines = []
    }
  } else if (localDone && streamed && !completed) {
    assistantKind = 'assistant'
    assistantText = streamed
    assistantLines = [{ kind: 'text', label: '', detail: '', state: 'ok', text: streamed }]
  } else if (completed) {
    assistantKind = 'assistant'
    assistantText = completed
    assistantLines = [{ kind: 'text', label: '', detail: '', state: 'ok', text: completed }]
  } else if (streamed) {
    assistantKind = 'assistant'
    assistantText = streamed
    assistantLines = [{ kind: 'text', label: '', detail: '', state: 'ok', text: streamed }]
  }

  return {
    id: String((session && session.id) || ''),
    title: sessionDisplayTitle(session, '未命名会话'),
    busy,
    pending,
    lastError: Boolean(content.lastError),
    archived: Boolean(session && session.archived === true),
    turnCount: session && typeof session.turnCount === 'number' ? session.turnCount : null,
    subagentCount: session && typeof session.subagentCount === 'number' ? session.subagentCount : 0,
    updatedAt: sessionUpdatedAt(session),
    userKind: userText ? 'user' : 'empty',
    userText: userText || (isHydrating ? CARD_USER_HYDRATING : CARD_USER_FALLBACK),
    assistantKind,
    assistantText,
    assistantLines,
    latestAssistantSeq: session && Number.isFinite(session.latestAssistantSeq) ? session.latestAssistantSeq : null,
    latestAssistantChars:
      session && Number.isFinite(session.latestAssistantChars) ? session.latestAssistantChars : null,
  }
}

/** Stable reply identity for a preview session card (resets manual toggle on new reply). */
export function previewSessionAnswerKey(session, assistantText) {
  const id = String((session && session.id) || '')
  const seq = session && Number.isFinite(session.latestAssistantSeq) ? session.latestAssistantSeq : ''
  const text = String(assistantText == null ? '' : assistantText)
  return `${id}|${seq}|${text.length}|${text.slice(0, 64)}|${text.slice(-32)}`
}

/**
 * Resolve bottom-right AI summary badge & body mode for one M9.4 preview
 * session card:
 * - Workspace auto-summary switch defaults to OFF: cards show original Markdown
 *   and do NOT auto-request LLM summaries, YET still show the bottom-right
 *   hover badge so the user can manually summarize any individual session!
 * - When workspace auto-summary switch is ON: eligible idle replies (>200 chars)
 *   auto-request summaries and display summary mode by default.
 */
export function resolvePreviewSessionSummaryView(input) {
  const source = input && typeof input === 'object' ? input : {}
  const assistantKind = String(source.assistantKind || 'empty')
  const assistantText = String(source.assistantText == null ? '' : source.assistantText)
  const busy = source.busy === true
  const globalSummaryEnabled = source.globalSummaryEnabled !== false
  const autoSummaryEnabled = source.autoSummaryEnabled === true
  const manualOverride =
    source.manualOverride === 'summary' || source.manualOverride === 'original' ? source.manualOverride : null
  const summary = source.summary && typeof source.summary === 'object' ? source.summary : null
  const localPending = source.localPending === true
  const canRequest = source.canRequest === true
  const rawChars = Number(source.assistantChars)
  const effectiveChars = Number.isFinite(rawChars) && rawChars > 0 ? rawChars : assistantText.trim().length

  const plainOriginal = {
    mode: 'original',
    showBadge: false,
    badgeKind: null,
    badgeText: '',
    badgeTitle: '',
    badgeClickable: false,
    bodyKind: 'original',
    text: assistantText,
    truncatedOriginal: false,
    needsAutoRequest: false,
  }

  if (busy || assistantKind !== 'assistant') return plainOriginal
  if (!globalSummaryEnabled) return plainOriginal
  if (summary && (summary.status === 'disabled' || summary.status === 'short')) return plainOriginal
  if (effectiveChars <= CARD_SUMMARY_SHORT_LIMIT) return plainOriginal

  const truncatedOriginal = effectiveChars > CARD_SUMMARY_ORIGINAL_TRUNCATE_AT
  const summaryStatus = summary && typeof summary.status === 'string' ? summary.status : 'idle'
  const summaryText = summary && typeof summary.text === 'string' ? summary.text.trim() : ''

  if (summaryStatus === 'ready' && summaryText) {
    const defaultMode = autoSummaryEnabled ? 'summary' : 'original'
    const effectiveMode = manualOverride || defaultMode
    if (effectiveMode === 'summary') {
      return {
        mode: 'summary',
        showBadge: true,
        badgeKind: 'summary',
        badgeText: CARD_SUMMARY_BADGES.summary,
        badgeTitle: 'AI 概括 · 点击切换完整原文',
        badgeClickable: true,
        bodyKind: 'summary',
        text: summaryText,
        truncatedOriginal: false,
        needsAutoRequest: false,
      }
    }
    return {
      mode: 'original',
      showBadge: true,
      badgeKind: 'original',
      badgeText: CARD_SUMMARY_BADGES.original,
      badgeTitle: '完整原文 · 点击切换 AI 概括',
      badgeClickable: true,
      bodyKind: 'original',
      text: assistantText,
      truncatedOriginal,
      needsAutoRequest: false,
    }
  }

  if (summaryStatus === 'pending' || localPending) {
    return {
      mode: 'original',
      showBadge: true,
      badgeKind: 'pending',
      badgeText: CARD_SUMMARY_BADGES.pending,
      badgeTitle: '正在生成 AI 概括…',
      badgeClickable: false,
      bodyKind: 'original',
      text: assistantText,
      truncatedOriginal,
      needsAutoRequest: false,
    }
  }

  if (summaryStatus === 'failed') {
    return {
      mode: 'original',
      showBadge: true,
      badgeKind: 'failed',
      badgeText: CARD_SUMMARY_BADGES.failed,
      badgeTitle: '概括失败 · 点击手动重试',
      badgeClickable: true,
      bodyKind: 'original',
      text: assistantText,
      truncatedOriginal,
      needsAutoRequest: false,
    }
  }

  // `idle` (no summary generated yet):
  // - If workspace auto-summary is ON, request automatically.
  // - If workspace auto-summary is OFF, still show a clickable manual trigger
  //   badge in the bottom-right corner so the user can summarize this one session.
  return {
    mode: 'original',
    showBadge: canRequest,
    badgeKind: canRequest ? 'trigger' : null,
    badgeText: canRequest ? CARD_SUMMARY_BADGES.summary : '',
    badgeTitle: canRequest ? '点击为此会话生成 AI 概括' : '',
    badgeClickable: canRequest,
    bodyKind: 'original',
    text: assistantText,
    truncatedOriginal,
    needsAutoRequest: autoSummaryEnabled && canRequest,
  }
}

/**
 * Priority scheduler for M9.4 preview live `session/follow` streams.
 *
 * Allocation order (capped at `maxStreams`, default 10, user-customizable 1..32):
 *   1. Currently hovered subagent (300ms popover target -> immediate preemption)
 *   2. Running parent sessions (newest first)
 *   3. Running subagents (newest first)
 */
export function selectPreviewLiveTargets(input) {
  const source = input && typeof input === 'object' ? input : {}
  const maxStreams = clampPreviewMaxLiveStreams(
    typeof source.maxStreams === 'number' ? source.maxStreams : Number(source.maxStreams),
  )
  const parents = Array.isArray(source.parents) ? source.parents : []
  const subagents = Array.isArray(source.subagents) ? source.subagents : []
  const hoveredId = source.hoveredSubagentId ? String(source.hoveredSubagentId) : ''

  const out = []
  const seen = new Set()
  const pushRunning = (session) => {
    if (!session || !session.id) return
    if (!session.status || session.status.busy !== true) return
    const id = String(session.id)
    if (seen.has(id)) return
    seen.add(id)
    out.push({ workspaceId: id, sessionId: id })
  }

  if (hoveredId) {
    const hovered = subagents.find((item) => item && String(item.id) === hoveredId)
    if (hovered) pushRunning(hovered)
  }
  for (const session of parents.slice().sort(compareByUpdatedDesc)) {
    if (out.length >= maxStreams) break
    pushRunning(session)
  }
  for (const session of subagents.slice().sort(compareByUpdatedDesc)) {
    if (out.length >= maxStreams) break
    pushRunning(session)
  }
  return out.slice(0, maxStreams)
}

/** Format byte size compactly for the recent-files list and grid tooltip. */
export function formatPreviewFileSize(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

/**
 * Compute display fields (relative path, relative dir, tooltip, formatted
 * size/time) for one flattened recent file in the upper pane.
 */
export function previewFileDisplay(file, rootPath, nowMs) {
  const source = file && typeof file === 'object' ? file : {}
  const fullPath = String(source.path || '')
  const name =
    typeof source.name === 'string' && source.name
      ? source.name
      : fullPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || fullPath
  let relativePath = typeof source.relativePath === 'string' && source.relativePath ? source.relativePath : ''
  if (!relativePath && fullPath) {
    const normFile = fullPath.replace(/\\/g, '/')
    const normRoot = String(rootPath || '')
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
    if (normRoot && normFile.toLowerCase().startsWith(normRoot.toLowerCase() + '/')) {
      relativePath = normFile.slice(normRoot.length + 1)
    } else {
      relativePath = name
    }
  }
  const slashIndex = relativePath.lastIndexOf('/')
  const relativeDir = slashIndex > 0 ? relativePath.slice(0, slashIndex) : '.'
  const mtimeText = formatRelativeTime(source.mtime, nowMs)
  const sizeText = formatPreviewFileSize(source.size)
  const tooltip = `${relativePath || name}\n修改时间：${mtimeText}\n大小：${sizeText}`
  return {
    path: fullPath,
    name,
    relativePath: relativePath || name,
    relativeDir,
    mtime: Number(source.mtime) || 0,
    size: Number(source.size) || 0,
    mtimeText,
    sizeText,
    tooltip,
  }
}

/**
 * Compute vertical capsule dimensions (width, height, gap) from the dense-LED
 * size knob (`6..24`). Keeps the skeuomorphic hardware drive/NIC pill ratio.
 */
export function ledCapsuleDimensions(ledSize) {
  const size = Math.max(6, Math.min(24, Math.round(Number(ledSize) || 12)))
  const width = Math.max(4, Math.round(size * 0.62))
  const height = Math.max(8, Math.round(size * 1.35))
  const gap = Math.max(4, Math.round(size * 0.45))
  return { size, width, height, gap }
}

function normPathKey(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/**
 * Optimistically derive an immediate 0ms preview skeleton from `snapshot.sessions`
 * + `snapshot.workspaces` while the first `workspacePreview` RPC is in flight.
 * Returns `null` when the live store has no matching sessions yet.
 */
export function seedPreviewFromSnapshot({ workspace, snapshot, includeArchived = false } = {}) {
  if (!workspace || !workspace.id) return null
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {}
  const allSessions = Array.isArray(snap.sessions) ? snap.sessions : []
  if (allSessions.length === 0) return null

  const wsId = String(workspace.id)
  const wsPathKey = normPathKey(workspace.path)
  const memberIds = new Set(Array.isArray(workspace.sessionIds) ? workspace.sessionIds.map(String) : [])
  const snapWorkspaces = Array.isArray(snap.workspaces) ? snap.workspaces : []
  for (const item of snapWorkspaces) {
    if (!item) continue
    if (String(item.id || '') === wsId || (wsPathKey && normPathKey(item.path) === wsPathKey)) {
      for (const sid of Array.isArray(item.sessionIds) ? item.sessionIds : []) {
        if (sid) memberIds.add(String(sid))
      }
    }
  }

  const archivedSet = new Set(Array.isArray(snap.archivedIds) ? snap.archivedIds.map(String) : [])
  const pinnedList = Array.isArray(snap.pinnedIds) ? snap.pinnedIds.map(String) : []
  const pinIndex = new Map()
  for (let i = 0; i < pinnedList.length; i += 1) {
    if (pinnedList[i] && !pinIndex.has(pinnedList[i])) pinIndex.set(pinnedList[i], i)
  }

  const byId = new Map()
  const matched = new Set()
  const pending = []
  for (const item of allSessions) {
    if (!item) continue
    const sid = String(item.sessionId || item.id || '')
    if (!sid) continue
    byId.set(sid, item)
    if (memberIds.has(sid) || (wsPathKey && item.cwd && normPathKey(item.cwd) === wsPathKey)) {
      matched.add(sid)
    } else {
      pending.push(item)
    }
  }

  for (const item of pending) {
    const sid = String(item.sessionId || item.id || '')
    let cursor = item.parentSessionId ? String(item.parentSessionId) : ''
    const seen = new Set([sid])
    for (let hop = 0; hop < 16 && cursor; hop += 1) {
      if (seen.has(cursor)) break
      seen.add(cursor)
      if (matched.has(cursor)) {
        matched.add(sid)
        break
      }
      const parent = byId.get(cursor)
      cursor = parent && parent.parentSessionId ? String(parent.parentSessionId) : ''
    }
  }

  if (matched.size === 0) return null

  const inScope = []
  for (const sid of matched) {
    if (!includeArchived && archivedSet.has(sid)) continue
    const raw = byId.get(sid)
    if (raw) inScope.push(raw)
  }
  if (inScope.length === 0) return null

  const childrenCount = new Map()
  for (const item of inScope) {
    const pid = item.parentSessionId ? String(item.parentSessionId) : ''
    if (!pid) continue
    childrenCount.set(pid, (childrenCount.get(pid) || 0) + 1)
  }

  const sessions = inScope.map((item) => {
    const sid = String(item.sessionId || item.id || '')
    const isSubagent =
      item.origin === 'subagent' ||
      (item.workspaceMember !== true && !memberIds.has(sid) && Boolean(item.parentSessionId))
    const pinnedRank = !isSubagent && pinIndex.has(sid) ? pinIndex.get(sid) : null
    const blank = item.blank === true
    return {
      id: sid,
      title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : null,
      updatedAt: Number(item.updatedAt) || 0,
      archived: archivedSet.has(sid),
      pinned: pinnedRank !== null,
      pinnedOrder: pinnedRank,
      parentSessionId: item.parentSessionId ? String(item.parentSessionId) : null,
      workspaceMember: item.workspaceMember === true || memberIds.has(sid),
      origin: item.origin === 'subagent' ? 'subagent' : null,
      turnCount: blank ? 0 : null,
      subagentCount: childrenCount.get(sid) || 0,
      totalTokens: blank ? 0 : null,
      modelDurationMs: blank ? 0 : null,
      timeSpanMs: null,
      status: {
        busy: item.running === true,
        pending: false,
        unread: false,
        replySeq: null,
      },
      hydrated: blank,
    }
  })

  return {
    workspaceId: wsId,
    status: 'seed',
    error: null,
    filesReady: false,
    files: [],
    sessions,
    revision: 0,
    hydrationPending: true,
  }
}

/**
 * Compute the horizontal virtualization window for fixed-width (280px) upper
 * session cards. Preserves exact `count * cardWidth + (count - 1) * gap` scroll
 * width accounting for CSS flex `gap` before/after spacer nodes.
 */
export function computeHorizontalCardWindow({
  count = 0,
  scrollLeft = 0,
  viewportWidth = 0,
  cardWidth = PREVIEW_CARD_WIDTH,
  gap = PREVIEW_CARD_GAP,
  overscan = 3,
  threshold = PREVIEW_CARD_WINDOW_THRESHOLD,
  ensureIndex = -1,
} = {}) {
  const total = Math.max(0, Math.floor(Number(count) || 0))
  const w = Math.max(1, Number(cardWidth) || PREVIEW_CARD_WIDTH)
  const g = Math.max(0, Number(gap) || 0)
  const stride = w + g
  const safeThreshold = Math.max(1, Math.floor(Number(threshold) || PREVIEW_CARD_WINDOW_THRESHOLD))
  const safeOverscan = Math.max(0, Math.floor(Number(overscan) || 0))
  const ensure = Number.isInteger(ensureIndex) && ensureIndex >= 0 && ensureIndex < total ? ensureIndex : -1

  if (total <= safeThreshold) {
    return { windowed: false, startIndex: 0, endIndex: total, leadingPx: 0, trailingPx: 0 }
  }

  let startIndex
  let endIndex
  const vp = Number(viewportWidth) || 0
  if (vp <= 0) {
    if (ensure >= 0) {
      startIndex = Math.max(0, ensure - safeOverscan)
      endIndex = Math.min(total, Math.max(startIndex + safeThreshold, ensure + safeOverscan + 1))
      if (endIndex - startIndex < safeThreshold) {
        startIndex = Math.max(0, endIndex - safeThreshold)
      }
    } else {
      startIndex = 0
      endIndex = Math.min(total, safeThreshold)
    }
  } else {
    const left = Math.max(0, Number(scrollLeft) || 0)
    const maxIndex = Math.max(0, total - 1)
    const firstVisible = Math.min(maxIndex, Math.max(0, Math.floor(left / stride)))
    const lastVisible = Math.min(maxIndex, Math.max(firstVisible, Math.floor((left + vp) / stride)))
    startIndex = Math.max(0, firstVisible - safeOverscan)
    endIndex = Math.min(total, lastVisible + 1 + safeOverscan)
    if (ensure >= 0) {
      if (ensure < startIndex) startIndex = Math.max(0, ensure - safeOverscan)
      if (ensure >= endIndex) endIndex = Math.min(total, ensure + 1 + safeOverscan)
    }
    if (startIndex > endIndex) startIndex = Math.max(0, endIndex - 1)
  }

  const leadingPx = startIndex > 0 ? Math.max(0, startIndex * stride - g) : 0
  const trailingPx = endIndex < total ? Math.max(0, (total - endIndex) * stride - g) : 0
  return {
    windowed: startIndex > 0 || endIndex < total,
    startIndex,
    endIndex,
    leadingPx,
    trailingPx,
  }
}

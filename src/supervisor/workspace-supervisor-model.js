/**
 * Pure domain & presentation model for the M9.5 AI Supervisor Panel.
 *
 * Zero DOM, zero React, zero RPC, zero module-level mutable state.
 */
import { leafName, pathKey } from '../core/pending-inbox.js'
export { mergePendingInboxItems } from '../core/pending-inbox.js'

/** Count pending items by interaction kind. */
export function countPendingByKind(items) {
  let total = 0
  let approvals = 0
  let questions = 0
  let planReviews = 0
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue
    total += 1
    if (item.kind === 'approval') approvals += 1
    else if (item.kind === 'plan-review') planReviews += 1
    else questions += 1
  }
  return { total, approvals, questions, planReviews }
}

/** Format wait duration concisely for inbox badges. */
export function formatWaitingDuration(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value < 5000) return '刚刚'
  if (value < 60000) return `${Math.floor(value / 1000)}秒`
  if (value < 3600000) return `${Math.floor(value / 60000)}分钟`
  return `${Math.floor(value / 3600000)}小时+`
}

function toneForSectionLabel(label) {
  if (label.includes('主线') || label.includes('目标')) return 'goal'
  if (label.includes('达成') || label.includes('完成')) return 'done'
  if (label.includes('待继续') || label.includes('当前') || label.includes('卡点')) return 'next'
  return 'section'
}

/**
 * Parse structured briefing / 3-line subagent progress text into renderable
 * sections (`【...】` or `🎯/✅/⏳` prefixed lines), with plain-text fallback.
 */
export function parseBriefingSections(text) {
  const raw = String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .trim()
  if (!raw) return []

  const lines = raw.split('\n')
  const sections = []
  let current = null

  const bracketRe = /^【([^】]+)】\s*(.*)$/
  const emojiRe = /^(🎯|✅|⏳)\s*([^：:]+)[：:]\s*(.*)$/

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const bracketMatch = bracketRe.exec(line)
    if (bracketMatch) {
      if (current) sections.push(current)
      const label = bracketMatch[1].trim()
      current = {
        label,
        body: bracketMatch[2].trim(),
        tone: toneForSectionLabel(label),
      }
      continue
    }
    const emojiMatch = emojiRe.exec(line)
    if (emojiMatch) {
      if (current) sections.push(current)
      const label = `${emojiMatch[1]} ${emojiMatch[2].trim()}`
      current = {
        label,
        body: emojiMatch[3].trim(),
        tone: toneForSectionLabel(label),
      }
      continue
    }
    if (current) {
      current.body = current.body ? `${current.body}\n${line}` : line
    }
  }
  if (current) sections.push(current)

  if (sections.length > 0) return sections
  return [{ label: '', body: raw, tone: 'plain' }]
}

/** Filter briefing subagents by `'active'` or `'all'`. */
export function filterBriefingSubagents(subagents, filterMode = 'all') {
  const list = Array.isArray(subagents) ? subagents.filter(Boolean) : []
  if (filterMode === 'active') {
    return list.filter((item) => item.running === true || item.pending === true || item.error === true)
  }
  return list
}

/**
 * Guard automatic briefing/subagent LLM requests:
 * - Never triggers when already `pending`, `empty`, or `failed` (manual retry required);
 * - Respects the 20s cooldown (`cooldownRemainingMs` or `now - lastAttemptAt`);
 * - Triggers when `idle`, or when `ready` and `stale === true`.
 */
export function shouldAutoRequestBriefing(entry, { now, cooldownMs = 20000 } = {}) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.status === 'pending' || entry.status === 'empty' || entry.status === 'failed') return false
  if (Number.isFinite(Number(entry.cooldownRemainingMs)) && Number(entry.cooldownRemainingMs) > 0) {
    return false
  }
  if (Number.isFinite(Number(entry.lastAttemptAt)) && Number(entry.lastAttemptAt) > 0) {
    const at = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
    if (at - Number(entry.lastAttemptAt) < cooldownMs) return false
  }
  if (entry.status === 'idle') return true
  if (entry.status === 'ready' && entry.stale === true) return true
  return false
}

/* --------------------------------------------------------------------- */
/* Stage 2: References, Drag Payload Parsing, Context Strip & Turn Match */
/* --------------------------------------------------------------------- */

export const SUPERVISOR_REF_MIME = 'application/x-dsh-supervisor-ref'
export const MAX_SUPERVISOR_REFS = 12

const CTX_START = '<!--FM_SUPERVISOR_CTX_START-->'
const CTX_END = '<!--FM_SUPERVISOR_CTX_END-->'

/** Normalize a workspace, session, subagent, or file reference chip. */
export function normalizeSupervisorRef(raw) {
  if (!raw || typeof raw !== 'object') return null
  const kind = String(raw.kind || '').trim()
  if (kind === 'workspace') {
    const workspaceId = String(raw.workspaceId || raw.id || '').trim()
    const filePath = String(raw.path || '').trim()
    const key = workspaceId || filePath
    if (!key) return null
    return {
      id: `workspace:${key}`,
      kind: 'workspace',
      workspaceId: workspaceId || null,
      path: filePath,
      title: String(raw.title || leafName(filePath) || workspaceId || '工作区'),
    }
  }
  if (kind === 'session' || kind === 'subagent') {
    const sessionId = String(raw.sessionId || raw.id || '').trim()
    if (!sessionId) return null
    return {
      id: `${kind}:${sessionId}`,
      kind,
      sessionId,
      workspaceId: raw.workspaceId ? String(raw.workspaceId) : null,
      path: raw.path ? String(raw.path) : '',
      title: String(raw.subagentLabel || raw.subagentName || raw.title || raw.sessionTitle || sessionId),
    }
  }
  if (kind === 'file') {
    const filePath = String(raw.path || raw.id || '').trim()
    if (!filePath) return null
    return {
      id: `file:${pathKey(filePath) || filePath}`,
      kind: 'file',
      path: filePath,
      workspaceId: raw.workspaceId ? String(raw.workspaceId) : null,
      title: String(raw.title || raw.name || leafName(filePath) || filePath),
    }
  }
  return null
}

/** Merge new candidate refs into existing list without duplicates (capped). */
export function mergeSupervisorRefs(existing = [], additions = []) {
  const out = []
  const seen = new Set()
  const addOne = (item) => {
    const clean = normalizeSupervisorRef(item)
    if (!clean || seen.has(clean.id)) return
    if (out.length >= MAX_SUPERVISOR_REFS) return
    seen.add(clean.id)
    out.push(clean)
  }
  for (const item of Array.isArray(existing) ? existing : []) addOne(item)
  for (const item of Array.isArray(additions) ? additions : []) addOne(item)
  return out
}

function tryJsonParse(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * Parse drop payloads from WorkspaceManager (workspaces/sessions/mixed),
 * WorkspacePreview (session cards, subagent rows, recent files), File entries,
 * or plain text paths into normalized supervisor reference chips.
 */
export function parseDropSupervisorRefs(dataTransfer, fallbackPayload = null) {
  const refs = []
  const getData = (mime) => {
    if (!dataTransfer || typeof dataTransfer.getData !== 'function') return ''
    try {
      return String(dataTransfer.getData(mime) || '')
    } catch {
      return ''
    }
  }

  const directJson = tryJsonParse(getData(SUPERVISOR_REF_MIME))
  if (directJson) {
    for (const item of Array.isArray(directJson) ? directJson : [directJson]) {
      const clean = normalizeSupervisorRef(item)
      if (clean) refs.push(clean)
    }
    if (refs.length > 0) return mergeSupervisorRefs([], refs)
  }

  const wmSelection =
    tryJsonParse(getData('application/x-dsh-wm-selection')) ||
    (fallbackPayload && typeof fallbackPayload === 'object' ? fallbackPayload : null)
  if (wmSelection) {
    if (Array.isArray(wmSelection.workspaces)) {
      for (const ws of wmSelection.workspaces) {
        const clean = normalizeSupervisorRef({ ...ws, kind: 'workspace' })
        if (clean) refs.push(clean)
      }
    }
    if (Array.isArray(wmSelection.sessions)) {
      for (const sess of wmSelection.sessions) {
        const clean = normalizeSupervisorRef({ ...sess, kind: sess && sess.isSubagent ? 'subagent' : 'session' })
        if (clean) refs.push(clean)
      }
    }
    if (wmSelection.kind === 'workspace' && !Array.isArray(wmSelection.workspaces)) {
      const list = Array.isArray(wmSelection.items) ? wmSelection.items : [wmSelection]
      for (const ws of list) {
        const clean = normalizeSupervisorRef({ ...ws, kind: 'workspace' })
        if (clean) refs.push(clean)
      }
    } else if (
      (wmSelection.kind === 'session' || wmSelection.kind === 'subagent') &&
      !Array.isArray(wmSelection.sessions)
    ) {
      const list = Array.isArray(wmSelection.items) ? wmSelection.items : [wmSelection]
      for (const sess of list) {
        const clean = normalizeSupervisorRef({ ...sess, kind: wmSelection.kind })
        if (clean) refs.push(clean)
      }
    }
    if (refs.length > 0) return mergeSupervisorRefs([], refs)
  }

  const wsRef = tryJsonParse(getData('application/x-dsh-workspace-reference'))
  if (wsRef) {
    const list = Array.isArray(wsRef.items) ? wsRef.items : [wsRef]
    for (const ws of list) {
      const clean = normalizeSupervisorRef({ ...ws, kind: 'workspace' })
      if (clean) refs.push(clean)
    }
  }

  const sessRef = tryJsonParse(getData('application/x-dsh-session-reference'))
  if (sessRef) {
    const list = Array.isArray(sessRef.items) ? sessRef.items : [sessRef]
    for (const sess of list) {
      const clean = normalizeSupervisorRef({ ...sess, kind: sess && sess.isSubagent ? 'subagent' : 'session' })
      if (clean) refs.push(clean)
    }
  }
  if (refs.length > 0) return mergeSupervisorRefs([], refs)

  const filesRef = tryJsonParse(getData('application/x-dsh-files') || getData('application/x-dsh-file-entries'))
  if (filesRef) {
    const list = Array.isArray(filesRef) ? filesRef : Array.isArray(filesRef.entries) ? filesRef.entries : [filesRef]
    for (const entry of list) {
      const p = typeof entry === 'string' ? entry : entry && entry.path
      if (!p) continue
      const clean = normalizeSupervisorRef({ kind: 'file', path: p, title: (entry && entry.name) || leafName(p) })
      if (clean) refs.push(clean)
    }
    if (refs.length > 0) return mergeSupervisorRefs([], refs)
  }

  const plain = getData('text/plain').trim()
  if (plain) {
    for (const line of plain.split(/\r?\n/)) {
      const token = line.trim()
      if (!token) continue
      if (/^[a-zA-Z]:[\\/]/.test(token) || token.startsWith('/')) {
        const clean = normalizeSupervisorRef({ kind: 'file', path: token, title: leafName(token) })
        if (clean) refs.push(clean)
      }
    }
  }
  return mergeSupervisorRefs([], refs)
}

/** Remove injected supervisor memory/reference markers so bubbles display clean user text. */
export function stripInjectedSupervisorContext(text) {
  const raw = String(text == null ? '' : text)
  const start = raw.indexOf(CTX_START)
  if (start === -1) return raw.trim()
  const end = raw.indexOf(CTX_END, start + CTX_START.length)
  if (end === -1) return raw.trim()
  const after = raw.slice(end + CTX_END.length)
  const before = raw.slice(0, start)
  return (before + after).replace(/^\s+/, '').trim()
}

/** Match a user conversation row against stored turn checkpoints (by seq or text). */
export function matchTurnForUserRow(row, turns, userIndex = 0, sessionId = '') {
  const cleanSid = typeof sessionId === 'string' ? sessionId.trim() : ''
  const list = Array.isArray(turns)
    ? turns.filter((t) => {
        if (!t || t.rolledBackAt) return false
        if (cleanSid && t.sessionId && String(t.sessionId).trim() !== cleanSid) return false
        return true
      })
    : []
  if (!row || list.length === 0) return null
  const seq = Number(row.seq)
  if (Number.isFinite(seq) && seq > 0) {
    const bySeq = list.find(
      (t) => Number(t.userSeq) === seq || (Number(t.beforeSeq) >= 0 && seq === Number(t.beforeSeq) + 1),
    )
    if (bySeq) return bySeq
  }
  const cleanRowText = stripInjectedSupervisorContext(row.text || '')
  const byText = list.find((t) => t.userText && t.userText.trim() === cleanRowText)
  if (byText) return byText
  return list[userIndex] || null
}

/**
 * Derive automatic context references directly from the centre panel's current
 * selection (`selectedRefs` from multi/single selection, or fallback to
 * `focusedSessionId` / `workspace`).
 */
export function resolveAutoSelectionRefs({ selectedRefs, workspace, focusedSessionId, sessions } = {}) {
  if (Array.isArray(selectedRefs) && selectedRefs.length > 0) {
    return mergeSupervisorRefs([], selectedRefs).map((ref) => Object.assign({}, ref, { auto: true }))
  }
  const ws = workspace && typeof workspace === 'object' ? workspace : null
  const wsId = ws && ws.id ? String(ws.id) : ''
  const wsPath = ws && ws.path ? String(ws.path) : ''
  const wsTitle = (ws && (ws.title || leafName(wsPath))) || wsId
  const sid = typeof focusedSessionId === 'string' && focusedSessionId.trim() ? focusedSessionId.trim() : ''
  if (sid) {
    const found = (Array.isArray(sessions) ? sessions : []).find(
      (item) => item && String(item.sessionId || item.id || '') === sid,
    )
    const ref = normalizeSupervisorRef({
      kind: 'session',
      sessionId: sid,
      workspaceId: wsId || (found && found.workspaceId) || null,
      path: (found && found.cwd) || wsPath,
      title: (found && (found.title || found.sessionTitle)) || sid,
    })
    return ref ? [Object.assign({}, ref, { auto: true })] : []
  }
  if (wsId || wsPath) {
    const ref = normalizeSupervisorRef({
      kind: 'workspace',
      workspaceId: wsId || null,
      path: wsPath,
      title: wsTitle,
    })
    return ref ? [Object.assign({}, ref, { auto: true })] : []
  }
  return []
}

/**
 * Combine auto-selected centre-panel refs with manually pinned refs (drag/drop,
 * right-click, or withdrawal refill), excluding any auto ids explicitly
 * dismissed for the current selection.
 */
export function combineSupervisorRefs(autoRefs = [], manualRefs = [], dismissedAutoIds = []) {
  const dismissed =
    dismissedAutoIds instanceof Set
      ? dismissedAutoIds
      : new Set(Array.isArray(dismissedAutoIds) ? dismissedAutoIds : [])
  const manualList = mergeSupervisorRefs([], manualRefs)
  const manualIdSet = new Set(manualList.map((ref) => ref.id))
  const out = []
  const seen = new Set()

  for (const raw of Array.isArray(autoRefs) ? autoRefs : []) {
    const clean = normalizeSupervisorRef(raw)
    if (!clean || dismissed.has(clean.id) || seen.has(clean.id)) continue
    if (out.length >= MAX_SUPERVISOR_REFS) break
    seen.add(clean.id)
    out.push(Object.assign({}, clean, { auto: !manualIdSet.has(clean.id) }))
  }

  for (const ref of manualList) {
    if (!ref || seen.has(ref.id)) continue
    if (out.length >= MAX_SUPERVISOR_REFS) break
    seen.add(ref.id)
    out.push(Object.assign({}, ref, { auto: false }))
  }

  return out
}

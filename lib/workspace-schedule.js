/**
 * Pure Host-side Workspace Schedule clustering, overnight splitting,
 * Fork dedupe, net-duration union, visual-bottom packing, and swatch hashing.
 *
 * Zero Host / DOM / filesystem I/O dependencies — directly unit-testable.
 */

import { isLabeledScheduleKind, isSilentWakeupKind } from '../src/core/ai-events.js'

export const MIN_BLOCK_PX = 42
export const DEFAULT_PX_PER_HOUR = 66
export const DEFAULT_MIN_VISUAL_MINUTES = 40

export const WS_SWATCH_KEYS = Object.freeze([
  'teal',
  'ochre',
  'indigo',
  'terracotta',
  'moss',
  'plum',
  'umber',
  'steel',
  'coral',
  'jade',
  'cyan',
  'violet',
  'amber',
  'rose',
  'olive',
  'slate',
])

const MAX_BLOCK_FILES = 24
const MSG_USER_MAX_CHARS = 144
const MSG_REPLY_MAX_CHARS = 140

const VALID_GAP_MINUTES = Object.freeze({ 15: 15, 30: 30, 60: 60 })
const VALID_PHASE_TYPES = Object.freeze({
  design: 'design',
  implement: 'implement',
  debug: 'debug',
  polish: 'polish',
  research: 'research',
  discuss: 'discuss',
})

const MAX_OVERNIGHT_SPLIT_DAYS = 7
const RAW_TITLE_MAX_CHARS = 44
const RAW_SNIPPET_MAX_CHARS = 76
const MEANINGFUL_PROMPT_MIN_CHARS = 6
const FORK_CREATED_GRACE_MS = 2000

function pad2(n) {
  return String(Math.floor(n)).padStart(2, '0')
}

function clampChars(text, maxChars) {
  const clean = String(text == null ? '' : text)
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  const chars = Array.from(clean)
  return chars.length <= maxChars ? clean : chars.slice(0, maxChars).join('')
}

function normalizeGapMinutes(gapMinutes) {
  const n = Math.floor(Number(gapMinutes) || 30)
  return Object.hasOwn(VALID_GAP_MINUTES, n) ? VALID_GAP_MINUTES[n] : 30
}

function normalizePhaseType(raw) {
  const k = String(raw || '')
    .trim()
    .toLowerCase()
  return Object.hasOwn(VALID_PHASE_TYPES, k) ? VALID_PHASE_TYPES[k] : 'none'
}

/**
 * Deterministic 32-bit FNV-1a hash mapping a workspace key/path/id to one of 16 mineral swatches.
 */
export function defaultSwatchForWorkspaceKey(workspaceKey) {
  const str = String(workspaceKey || '')
    .trim()
    .toLowerCase()
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return WS_SWATCH_KEYS[(h >>> 0) % WS_SWATCH_KEYS.length]
}

/**
 * Deterministic collision-free 16-color assignment across all known workspaces:
 * sorts by `(createdAt asc [positive timestamps first], normalized path/id asc, id asc)`
 * BEFORE permanent-exclusion filtering so <= 16 workspaces never collide and
 * hiding/adding workspaces never shifts existing assignments.
 */
export function assignCollisionFreeSwatches(workspaces) {
  const out = new Map()
  if (!Array.isArray(workspaces) || workspaces.length === 0) return out
  const sorted = workspaces
    .filter((w) => Boolean(w && w.id))
    .slice()
    .sort((a, b) => {
      const aTs = Number.isFinite(Number(a.createdAt)) && Number(a.createdAt) > 0 ? Number(a.createdAt) : Infinity
      const bTs = Number.isFinite(Number(b.createdAt)) && Number(b.createdAt) > 0 ? Number(b.createdAt) : Infinity
      if (aTs !== bTs) return aTs - bTs
      const aKey = String(a.path || a.id)
        .trim()
        .toLowerCase()
      const bKey = String(b.path || b.id)
        .trim()
        .toLowerCase()
      if (aKey !== bKey) return aKey < bKey ? -1 : 1
      return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0
    })
  for (let i = 0; i < sorted.length; i += 1) {
    out.set(sorted[i].id, WS_SWATCH_KEYS[i % WS_SWATCH_KEYS.length])
  }
  return out
}

function resolveDayInfo(ms, tzOffsetMin) {
  const t = Number(ms) || 0
  if (typeof tzOffsetMin === 'number' && Number.isFinite(tzOffsetMin)) {
    const shifted = t - tzOffsetMin * 60000
    const d = new Date(shifted)
    const y = d.getUTCFullYear()
    const m = d.getUTCMonth()
    const day = d.getUTCDate()
    const date = `${y}-${pad2(m + 1)}-${pad2(day)}`
    const dayStartMs = Date.UTC(y, m, day) + tzOffsetMin * 60000
    const nextDayStartMs = Date.UTC(y, m, day + 1) + tzOffsetMin * 60000
    const minuteOfDay = d.getUTCHours() * 60 + d.getUTCMinutes()
    return { date, dayStartMs, nextDayStartMs, minuteOfDay }
  }
  const d = new Date(t)
  const y = d.getFullYear()
  const m = d.getMonth()
  const day = d.getDate()
  const date = `${y}-${pad2(m + 1)}-${pad2(day)}`
  const dayStartMs = new Date(y, m, day, 0, 0, 0, 0).getTime()
  const nextDayStartMs = new Date(y, m, day + 1, 0, 0, 0, 0).getTime()
  const minuteOfDay = d.getHours() * 60 + d.getMinutes()
  return { date, dayStartMs, nextDayStartMs, minuteOfDay }
}

/** Format epoch ms as local `YYYY-MM-DD` (respecting optional JS `getTimezoneOffset()` `tzOffsetMin`). */
export function formatLocalIsoDate(ms, tzOffsetMin) {
  return resolveDayInfo(ms, tzOffsetMin).date
}

/** Return local minute of day `0..1439` for epoch ms. */
export function localMinuteOfDay(ms, tzOffsetMin) {
  const m = resolveDayInfo(ms, tzOffsetMin).minuteOfDay
  return Math.max(0, Math.min(1439, m))
}

/**
 * Split a single turn that straddles one or more local midnights into per-day segments.
 * Every emitted segment strictly satisfies `0 <= startMin < endMin <= 1440` and `endMin >= startMin + 1`.
 */
export function splitOvernightTurn(turn, tzOffsetMin) {
  if (!turn || typeof turn !== 'object') return []
  const startTs = Math.floor(Number(turn.startTs ?? turn.ts) || 0)
  if (startTs <= 0) return []
  const rawEndTs = Math.floor(Number(turn.endTs ?? startTs) || startTs)
  const endTs = Math.max(startTs, rawEndTs)

  const out = []
  let cursor = startTs
  for (let step = 0; step < MAX_OVERNIGHT_SPLIT_DAYS; step += 1) {
    const info = resolveDayInfo(cursor, tzOffsetMin)
    const startMin = Math.max(0, Math.min(1439, info.minuteOfDay))
    if (endTs <= info.nextDayStartMs || step === MAX_OVERNIGHT_SPLIT_DAYS - 1) {
      let endMin = 1440
      if (endTs < info.nextDayStartMs) {
        const endInfo = resolveDayInfo(endTs, tzOffsetMin)
        const rawEndMin = endInfo.date === info.date ? endInfo.minuteOfDay : 1440
        endMin = Math.min(1440, Math.max(startMin + 1, rawEndMin))
      } else {
        endMin = 1440
      }
      out.push(
        Object.assign({}, turn, {
          date: info.date,
          startTs: cursor,
          endTs: Math.min(endTs, info.nextDayStartMs),
          startMin,
          endMin,
        }),
      )
      break
    }
    out.push(
      Object.assign({}, turn, {
        date: info.date,
        startTs: cursor,
        endTs: info.nextDayStartMs,
        startMin,
        endMin: 1440,
      }),
    )
    cursor = info.nextDayStartMs
    if (cursor >= endTs) break
  }
  return out
}

/**
 * Split sorted turns across local day boundaries and silent gaps exceeding `gapMinutes`.
 */
export function splitTurnsBySilentGap(turns, gapMinutes = 30, tzOffsetMin) {
  const list = Array.isArray(turns) ? turns : []
  if (list.length === 0) return []
  const gapMs = normalizeGapMinutes(gapMinutes) * 60000

  const segments = []
  for (const t of list) {
    const parts = splitOvernightTurn(t, tzOffsetMin)
    for (const seg of parts) segments.push(seg)
  }
  if (segments.length === 0) return []

  segments.sort((a, b) => a.startTs - b.startTs || (a.startSeq || a.seq || 0) - (b.startSeq || b.seq || 0))

  const clusters = []
  let cur = [segments[0]]
  for (let i = 1; i < segments.length; i += 1) {
    const prev = cur[cur.length - 1]
    const next = segments[i]
    const sameDay = next.date === prev.date
    const gap = next.startTs - prev.endTs
    if (sameDay && gap <= gapMs) {
      cur.push(next)
    } else {
      clusters.push(cur)
      cur = [next]
    }
  }
  clusters.push(cur)
  return clusters
}

/**
 * Deduplicate inherited turns on forked child sessions:
 * 1. Exact `forkAtSeq > 0`: keep only turns with `seq > forkAtSeq`;
 * 2. Historical `forkAtSeq == null` / native fork without cutoff: fallback to `startTs >= childCreatedAt - 2000`.
 */
export function filterForkInheritedTurns(turns, { forkAtSeq = null, childCreatedAt = 0, hasForkLineage = false } = {}) {
  const list = Array.isArray(turns) ? turns : []
  const cutSeq = forkAtSeq !== null && forkAtSeq !== undefined ? Math.floor(Number(forkAtSeq)) : 0
  if (Number.isFinite(cutSeq) && cutSeq > 0) {
    const kept = list.filter((t) => {
      if (!t || typeof t !== 'object') return false
      const s = Math.floor(Number(t.seq ?? t.endSeq ?? t.startSeq) || 0)
      return s > cutSeq
    })
    return { turns: kept, inheritedCount: list.length - kept.length }
  }
  const createdMs = Math.floor(Number(childCreatedAt) || 0)
  if ((hasForkLineage || forkAtSeq === null) && createdMs > 0 && hasForkLineage) {
    const cutoffTs = createdMs - FORK_CREATED_GRACE_MS
    const kept = list.filter((t) => {
      if (!t || typeof t !== 'object') return false
      const ts = Math.floor(Number(t.startTs ?? t.ts) || 0)
      return ts >= cutoffTs
    })
    return { turns: kept, inheritedCount: list.length - kept.length }
  }
  return { turns: list.slice(), inheritedCount: 0 }
}

/**
 * Stable cross-session fingerprint for an identical inherited/copied turn.
 * Uses exact millisecond `startTs` plus normalized prompt text (omitting `endTs`
 * so an in-flight parent turn still matches a settled fork copy), with a
 * `(startTs, endTs, startSeq, seq)` fallback for text-less/image-only turns.
 */
export function turnDedupFingerprint(turn) {
  if (!turn || typeof turn !== 'object') return ''
  const startTs = Math.max(0, Math.floor(Number(turn.startTs ?? turn.ts) || 0))
  const endTs = Math.max(startTs, Math.floor(Number(turn.endTs ?? startTs) || 0))
  if (startTs <= 0) return ''
  const userNorm = String(turn.userPreview ?? turn.userText ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  if (userNorm) return `${startTs}|u:${userNorm}`
  const startSeq = Math.max(0, Math.floor(Number(turn.startSeq ?? turn.seq) || 0))
  const seq = Math.max(startSeq, Math.floor(Number(turn.seq ?? turn.endSeq ?? startSeq) || 0))
  return `${startTs}|${endTs}|s:${startSeq}:${seq}`
}

/**
 * Global cross-session fork/copy turn ownership (Active Mainline Priority):
 * For every turn fingerprint appearing in multiple visible sessions, picks the unique
 * owner using a strictly transitive, input-order-independent total order:
 *   1. Non-Sidechat over unpromoted Sidechat
 *   2. Unarchived over archived
 *   3. Largest `turnCount` (deepest continuation mainline)
 *   4. Largest `asOfSeq` (deepest event progression)
 *   5. Latest `updatedAt` (most recently active)
 *   6. Earliest `createdAt` (unknown `0` mapped to `Infinity`)
 *   7. Lexicographic `sessionId`
 *
 * Returns `{ turnsBySid, holdersByFingerprint }` so callers also know how many sibling/
 * ancestor/descendant fork sessions share each turn (for UI `含 N 个 fork 共享` metadata).
 */
export function analyzeCrossSessionTurnOwnership(sessionEntries = []) {
  const list = (Array.isArray(sessionEntries) ? sessionEntries : []).filter(
    (e) => e && typeof e === 'object' && typeof e.sessionId === 'string' && e.sessionId,
  )
  const turnsBySid = new Map()
  const holdersByFingerprint = new Map()
  if (list.length === 0) return { turnsBySid, holdersByFingerprint }

  const metaById = new Map()
  for (const e of list) {
    const turns = Array.isArray(e.turns) ? e.turns : []
    let maxTurnSeq = 0
    for (const t of turns) {
      const s = Math.floor(Number(t && (t.endSeq ?? t.seq ?? t.startSeq)) || 0)
      if (s > maxTurnSeq) maxTurnSeq = s
    }
    const asOfSeq = Math.max(0, Math.floor(Number(e.asOfSeq) || 0)) || maxTurnSeq
    const turnCount = Math.max(0, Math.floor(Number(e.turnCount) || 0)) || turns.length
    metaById.set(e.sessionId, {
      sessionId: e.sessionId,
      createdAt: Math.max(0, Math.floor(Number(e.createdAt) || 0)),
      updatedAt: Math.max(0, Math.floor(Number(e.updatedAt) || 0)),
      asOfSeq,
      turnCount,
      archived: Boolean(e.archived),
      isSidechat: Boolean(e.isSidechat),
      turns,
    })
  }

  function compareOwnersTotal(a, b) {
    if (a.sessionId === b.sessionId) return 0
    if (a.isSidechat !== b.isSidechat) return a.isSidechat ? 1 : -1
    if (a.archived !== b.archived) return a.archived ? 1 : -1
    if (a.turnCount !== b.turnCount) return b.turnCount - a.turnCount
    if (a.asOfSeq !== b.asOfSeq) return b.asOfSeq - a.asOfSeq
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    const ca = a.createdAt > 0 ? a.createdAt : Infinity
    const cb = b.createdAt > 0 ? b.createdAt : Infinity
    if (ca !== cb) return ca < cb ? -1 : 1
    return a.sessionId.localeCompare(b.sessionId)
  }

  for (const m of metaById.values()) {
    for (const t of m.turns) {
      const fp = turnDedupFingerprint(t)
      if (!fp) continue
      let set = holdersByFingerprint.get(fp)
      if (!set) {
        set = new Set()
        holdersByFingerprint.set(fp, set)
      }
      set.add(m.sessionId)
    }
  }

  const ownerByFingerprint = new Map()
  for (const [fp, holderIdSet] of holdersByFingerprint.entries()) {
    if (holderIdSet.size === 1) {
      ownerByFingerprint.set(fp, holderIdSet.values().next().value)
      continue
    }
    const pool = Array.from(holderIdSet, (sid) => metaById.get(sid))
    let winner = pool[0]
    for (let i = 1; i < pool.length; i += 1) {
      if (compareOwnersTotal(pool[i], winner) < 0) winner = pool[i]
    }
    ownerByFingerprint.set(fp, winner.sessionId)
  }

  for (const m of metaById.values()) {
    const kept = []
    for (const t of m.turns) {
      const fp = turnDedupFingerprint(t)
      if (!fp) {
        kept.push(t)
        continue
      }
      const winnerId = ownerByFingerprint.get(fp)
      if (!winnerId || winnerId === m.sessionId) {
        kept.push(t)
      }
    }
    turnsBySid.set(m.sessionId, kept)
  }

  return { turnsBySid, holdersByFingerprint }
}

/**
 * Convenience wrapper returning `Map<sessionId, ownedTurns[]>` under Active Mainline Priority.
 */
export function deduplicateCrossSessionTurns(sessionEntries = []) {
  return analyzeCrossSessionTurnOwnership(sessionEntries).turnsBySid
}

function lookupTurnSummary(summariesBySeq, seq) {
  if (!summariesBySeq || !seq) return null
  if (summariesBySeq instanceof Map) {
    return summariesBySeq.get(seq) || summariesBySeq.get(String(seq)) || null
  }
  if (typeof summariesBySeq === 'object') {
    return summariesBySeq[seq] || summariesBySeq[String(seq)] || null
  }
  return null
}

function deriveRawTitle(cluster, sessionTitle) {
  let firstShort = ''
  for (const t of cluster) {
    const text = clampChars(t.userPreview ?? t.userText ?? '', RAW_TITLE_MAX_CHARS)
    if (!text) continue
    if (Array.from(text).length >= MEANINGFUL_PROMPT_MIN_CHARS) return text
    if (!firstShort) firstShort = text
  }
  const fallbackSession = clampChars(sessionTitle, RAW_TITLE_MAX_CHARS)
  return fallbackSession || firstShort || '未命名会话'
}

function deriveRawSnippet(cluster, summariesBySeq, sessionRunning = false) {
  const last = cluster[cluster.length - 1]
  if (!last) return ''
  const seq = Math.floor(Number(last.seq ?? last.endSeq) || 0)
  const sum = lookupTurnSummary(summariesBySeq, seq)
  const sumText = sum ? clampChars(sum.summary200 || sum.title22 || '', RAW_SNIPPET_MAX_CHARS) : ''
  if (sumText) return sumText
  const replyText = clampChars(last.replyPreview ?? last.fullText ?? '', RAW_SNIPPET_MAX_CHARS)
  if (replyText) return replyText
  if (last.isInFlight) return sessionRunning ? '正在处理中…' : '该轮未产生回复'
  return ''
}

function collectClusterFiles(cluster) {
  const unique = new Set()
  let maxReported = 0
  for (const t of cluster) {
    const files = Array.isArray(t.files) ? t.files : []
    for (const f of files) {
      if (f && unique.size < MAX_BLOCK_FILES) unique.add(String(f))
    }
    const fc = Math.floor(Number(t.fileCount) || 0)
    if (fc > maxReported) maxReported = fc
  }
  const files = Array.from(unique)
  return { files, fileCount: Math.max(files.length, maxReported) }
}

/**
 * Stage 0 system-wakeup folding:
 * - Human messages (`triggerKind === 'human'` or empty) start a visible row.
 * - Scheduled triggers (`cron`, `schedule`, `webhook`) start a labeled visible row (`isScheduled: true`).
 * - System wakeups (`subagent-settled`, `tool-jobs`, `goal`, `agent-message`) are silently folded
 *   into the preceding visible row (extending endTs/endSeq/endTurn/turnSpan/files and recording
 *   `foldedCount` + `foldedKinds`).
 * - Leading wakeups fold into the first human prompt; if none exist, emits a single fallback row
 *   using `sessionTitle`.
 */
export function foldSystemWakeupTurns(turns, options = {}) {
  const list = Array.isArray(turns) ? turns : []
  if (list.length === 0) return []

  const tzOffsetMin = options.tzOffsetMin
  const maxUserChars = Math.max(16, Math.floor(Number(options.maxUserChars) || MSG_USER_MAX_CHARS))
  const maxReplyChars = Math.max(16, Math.floor(Number(options.maxReplyChars) || MSG_REPLY_MAX_CHARS))
  const sessionTitle = clampChars(options.sessionTitle || '', Math.max(RAW_TITLE_MAX_CHARS, maxUserChars))

  const out = []
  let pendingLeadingWakeups = []

  const mergeFiles = (target, incoming) => {
    if (!Array.isArray(incoming)) return
    for (const f of incoming) {
      const clean = String(f || '').trim()
      if (!clean || target.includes(clean)) continue
      target.push(clean)
      if (target.length >= MAX_BLOCK_FILES) break
    }
  }

  const getStartTs = (t) => Math.max(0, Math.floor(Number(t.startTs ?? t.ts) || 0))
  const getEndTs = (t) => {
    const s = getStartTs(t)
    const e = Math.max(s, Math.floor(Number(t.endTs ?? s) || s))
    return e > s ? e : s + 60_000
  }

  const foldInto = (seg, wake) => {
    const kind = String(wake.triggerKind || 'system').trim() || 'system'
    const ws = getStartTs(wake)
    const we = getEndTs(wake)
    const wStartSeq = Math.max(0, Math.floor(Number(wake.startSeq ?? wake.seq) || 0))
    const wEndSeq = Math.max(wStartSeq, Math.floor(Number(wake.endSeq ?? wake.seq) || 0))
    const wTurn = Math.max(1, Math.floor(Number(wake.turn) || seg.endTurn))

    if (ws > 0 && (seg.startTs === 0 || ws < seg.startTs)) seg.startTs = ws
    if (we > seg.endTs) seg.endTs = we
    if (wStartSeq > 0 && (seg.startSeq === 0 || wStartSeq < seg.startSeq)) seg.startSeq = wStartSeq
    if (wEndSeq > seg.endSeq) seg.endSeq = wEndSeq
    if (wTurn > seg.endTurn) seg.endTurn = wTurn
    seg.turnSpan += 1
    seg.foldedCount += 1
    if (!seg.foldedKinds.includes(kind)) seg.foldedKinds.push(kind)
    mergeFiles(seg.files, wake.files)
    const wakeReply = clampChars(wake.replyPreview ?? wake.fullText ?? '', maxReplyChars)
    if (wakeReply) seg.replyPreview = wakeReply
    if (wake.isInFlight) seg.isInFlight = true
  }

  for (let i = 0; i < list.length; i += 1) {
    const t = list[i]
    const rawKind =
      String(t.triggerKind || 'human')
        .trim()
        .toLowerCase() || 'human'
    const userRaw = clampChars(t.userPreview ?? t.userText ?? '', maxUserChars)
    const replyRaw = clampChars(t.replyPreview ?? t.fullText ?? '', maxReplyChars)
    const isSilent = isSilentWakeupKind(rawKind)
    const isScheduled = isLabeledScheduleKind(rawKind)

    if (isSilent) {
      if (out.length > 0) foldInto(out[out.length - 1], t)
      else pendingLeadingWakeups.push(t)
      continue
    }

    const startTs = getStartTs(t)
    const endTs = getEndTs(t)
    const startSeq = Math.max(0, Math.floor(Number(t.startSeq ?? t.seq) || 0))
    const seq = Math.max(startSeq, Math.floor(Number(t.seq ?? startSeq) || 0))
    const endSeq = Math.max(seq, Math.floor(Number(t.endSeq ?? seq) || 0))
    const turnNum = Math.max(1, Math.floor(Number(t.turn) || i + 1))

    const seg = {
      turn: turnNum,
      endTurn: turnNum,
      turnSpan: 1,
      seq,
      startSeq,
      endSeq,
      startTs,
      endTs,
      triggerKind: isScheduled ? rawKind : 'human',
      isScheduled,
      isFallback: !userRaw,
      userPreview: userRaw || sessionTitle || '',
      replyPreview: replyRaw,
      foldedCount: 0,
      foldedKinds: [],
      files: [],
      isInFlight: Boolean(t.isInFlight),
    }
    mergeFiles(seg.files, t.files)

    if (pendingLeadingWakeups.length > 0) {
      for (const w of pendingLeadingWakeups) foldInto(seg, w)
      pendingLeadingWakeups = []
    }
    out.push(seg)
  }

  if (out.length === 0 && pendingLeadingWakeups.length > 0) {
    const first = pendingLeadingWakeups[0]
    const startTs = getStartTs(first)
    const endTs = getEndTs(first)
    const startSeq = Math.max(0, Math.floor(Number(first.startSeq ?? first.seq) || 0))
    const seq = Math.max(startSeq, Math.floor(Number(first.seq ?? startSeq) || 0))
    const endSeq = Math.max(seq, Math.floor(Number(first.endSeq ?? seq) || 0))
    const turnNum = Math.max(1, Math.floor(Number(first.turn) || 1))
    const fallbackKind =
      String(first.triggerKind || 'system')
        .trim()
        .toLowerCase() || 'system'
    const fallbackSeg = {
      turn: turnNum,
      endTurn: turnNum,
      turnSpan: 1,
      seq,
      startSeq,
      endSeq,
      startTs,
      endTs,
      triggerKind: fallbackKind,
      isScheduled: false,
      isFallback: true,
      userPreview: sessionTitle || clampChars(first.userPreview ?? first.userText ?? '', maxUserChars),
      replyPreview: clampChars(first.replyPreview ?? first.fullText ?? '', maxReplyChars),
      foldedCount: pendingLeadingWakeups.length,
      foldedKinds: [fallbackKind],
      files: [],
      isInFlight: Boolean(first.isInFlight),
    }
    mergeFiles(fallbackSeg.files, first.files)
    for (let i = 1; i < pendingLeadingWakeups.length; i += 1) {
      foldInto(fallbackSeg, pendingLeadingWakeups[i])
      fallbackSeg.foldedCount -= 1
    }
    out.push(fallbackSeg)
  }

  const dayStartMs = typeof options.dayStartMs === 'number' ? options.dayStartMs : null
  const dayEndMs = typeof options.dayEndMs === 'number' ? options.dayEndMs : null

  return out.map((seg, idx) => {
    const clampedStartTs = dayStartMs !== null ? Math.max(dayStartMs, seg.startTs) : seg.startTs
    const clampedEndTs = dayEndMs !== null ? Math.min(dayEndMs, Math.max(clampedStartTs, seg.endTs)) : seg.endTs
    const refDayStart =
      dayStartMs !== null ? dayStartMs : resolveDayInfo(clampedStartTs || seg.startTs, tzOffsetMin).dayStartMs
    const startMin = Math.max(0, Math.min(1439, Math.floor((clampedStartTs - refDayStart) / 60000)))
    const endMin = Math.max(startMin + 1, Math.min(1440, Math.ceil((clampedEndTs - refDayStart) / 60000)))
    return {
      index: idx + 1,
      turn: seg.turn,
      endTurn: seg.endTurn,
      turnSpan: seg.turnSpan,
      seq: seg.seq,
      startSeq: seg.startSeq,
      endSeq: seg.endSeq,
      startTs: seg.startTs,
      endTs: seg.endTs,
      startMin,
      endMin,
      triggerKind: seg.triggerKind,
      isScheduled: seg.isScheduled,
      isFallback: seg.isFallback,
      userPreview: seg.userPreview,
      replyPreview: seg.replyPreview,
      foldedCount: seg.foldedCount,
      foldedKinds: seg.foldedKinds,
      files: seg.files,
      fileCount: seg.files.length,
      isInFlight: seg.isInFlight,
    }
  })
}

function countDistinctTurns(cluster) {
  const seen = new Set()
  for (const t of cluster) {
    const n = Math.floor(Number(t.turn) || 0)
    if (n > 0) seen.add(n)
    else seen.add(Math.floor(Number(t.seq || t.startSeq) || 0))
  }
  return Math.max(1, seen.size)
}

function matchTurnPhase(turn, validPhases) {
  const seq = Math.floor(Number(turn.seq ?? turn.endSeq ?? turn.startSeq) || 0)
  const startSeq = Math.floor(Number(turn.startSeq ?? seq) || 0)
  const endSeq = Math.floor(Number(turn.endSeq ?? seq) || 0)
  for (const ph of validPhases) {
    const pStart = Math.floor(Number(ph.startSeq) || 0)
    const pEnd = Math.floor(Number(ph.endSeq) || 0)
    if (pStart <= 0 || pEnd < pStart) continue
    if ((seq > 0 && seq >= pStart && seq <= pEnd) || (startSeq > 0 && endSeq >= pStart && startSeq <= pEnd)) {
      return ph
    }
  }
  return null
}

/**
 * Convert a single session's turns + optional v2 phases into canonical ScheduleBlock entries.
 */
export function buildSessionScheduleBlocks({
  session,
  workspace,
  turns = [],
  phases = [],
  summariesBySeq = null,
  forkInfo = null,
  holdersByFingerprint = null,
  skipInheritedFilter = false,
  gapMinutes = 30,
  tzOffsetMin,
} = {}) {
  const sess = session && typeof session === 'object' ? session : {}
  const ws = workspace && typeof workspace === 'object' ? workspace : {}
  const sessionId = String(sess.id || sess.sessionId || '')
  if (!sessionId) return []

  const gap = normalizeGapMinutes(gapMinutes)
  const normalizedFork =
    forkInfo && typeof forkInfo === 'object' && forkInfo.parentSessionId
      ? {
          parentSessionId: String(forkInfo.parentSessionId),
          parentTitle: String(forkInfo.parentTitle || ''),
          forkAtSeq:
            forkInfo.forkAtSeq !== null && forkInfo.forkAtSeq !== undefined && Number(forkInfo.forkAtSeq) > 0
              ? Math.floor(Number(forkInfo.forkAtSeq))
              : 0,
        }
      : null

  const sortedInput = (Array.isArray(turns) ? turns : [])
    .filter((t) => t && typeof t === 'object' && Number(t.startTs ?? t.ts) > 0)
    .slice()
    .sort(
      (a, b) =>
        (Number(a.startSeq ?? a.seq) || 0) - (Number(b.startSeq ?? b.seq) || 0) ||
        (Number(a.startTs ?? a.ts) || 0) - (Number(b.startTs ?? b.ts) || 0),
    )

  const deduped =
    normalizedFork && !skipInheritedFilter
      ? filterForkInheritedTurns(sortedInput, {
          forkAtSeq: normalizedFork.forkAtSeq > 0 ? normalizedFork.forkAtSeq : null,
          childCreatedAt: Number(sess.createdAt) || 0,
          hasForkLineage: true,
        }).turns
      : sortedInput

  if (deduped.length === 0) return []

  const validPhases = (Array.isArray(phases) ? phases : [])
    .filter((p) => {
      if (!p || typeof p !== 'object') return false
      const sv = Math.floor(Number(p.schemaVersion ?? p.schema_version) || 2)
      if (sv < 2) return false
      const pEnd = Math.floor(Number(p.endSeq ?? p.end_seq) || 0)
      if (normalizedFork && !skipInheritedFilter && normalizedFork.forkAtSeq > 0 && pEnd <= normalizedFork.forkAtSeq) {
        return false
      }
      return pEnd > 0
    })
    .slice()
    .sort((a, b) => (Number(a.startSeq) || 0) - (Number(b.startSeq) || 0))

  // Partition turns into contiguous phase / raw buckets so raw turns never merge across a phase.
  const runs = []
  for (const t of deduped) {
    const matchedPhase = matchTurnPhase(t, validPhases)
    const bucketKey = matchedPhase ? `phase:${matchedPhase.phaseId}` : 'raw'
    const prev = runs[runs.length - 1]
    if (prev && prev.bucketKey === bucketKey) {
      prev.turns.push(t)
    } else {
      runs.push({ bucketKey, phase: matchedPhase, turns: [t] })
    }
  }

  const lastKeptSeq = Math.floor(Number(deduped[deduped.length - 1].endSeq ?? deduped[deduped.length - 1].seq) || 0)
  const blocks = []
  let rawRunCounter = 0

  for (const run of runs) {
    const clusters = splitTurnsBySilentGap(run.turns, gap, tzOffsetMin)
    const partTotal = clusters.length
    if (!run.phase) rawRunCounter += 1

    for (let idx = 0; idx < clusters.length; idx += 1) {
      const cluster = clusters[idx]
      const first = cluster[0]
      const last = cluster[cluster.length - 1]
      const partIdx = idx + 1
      const date = first.date
      const startTs = first.startTs
      const endTs = Math.max(startTs, last.endTs)
      const startMin = Math.max(0, Math.min(1439, first.startMin))
      const endMin = Math.min(1440, Math.max(startMin + 1, last.endMin))
      const durationMin = Math.max(1, endMin - startMin)

      const seqCandidates = cluster.map((t) => Math.floor(Number(t.startSeq ?? t.seq) || 0)).filter((n) => n > 0)
      const minStartSeq = seqCandidates.length > 0 ? Math.min(...seqCandidates) : 0
      const endSeqCandidates = cluster.map((t) => Math.floor(Number(t.endSeq ?? t.seq) || 0)).filter((n) => n > 0)
      const maxEndSeq = endSeqCandidates.length > 0 ? Math.max(...endSeqCandidates) : minStartSeq
      const firstSeq = Math.floor(Number(first.seq ?? first.startSeq) || minStartSeq)
      const firstTurn = Math.max(1, Math.floor(Number(first.turn) || 1))
      const turnCount = countDistinctTurns(cluster)
      const hasInFlightTurn = cluster.some((t) => Boolean(t.isInFlight))
      const isLive = Boolean(
        sess.running && (hasInFlightTurn || (maxEndSeq === lastKeptSeq && idx === clusters.length - 1)),
      )
      const isShort = turnCount === 1 && durationMin <= 2 && !isLive

      const isPhase = Boolean(run.phase)
      const effPartIdx = isPhase ? partIdx : 1
      const effPartTotal = isPhase ? partTotal : 1
      const groupKey = isPhase
        ? `${sessionId}:phase:${run.phase.phaseId}`
        : `${sessionId}:raw:${rawRunCounter}:${minStartSeq}`
      const id = isPhase
        ? `${sessionId}:phase:${run.phase.phaseId}:p${partIdx}`
        : `${sessionId}:raw:${date}:${minStartSeq}-${maxEndSeq}:p${partIdx}`

      let sharedForkCount = 0
      if (holdersByFingerprint instanceof Map && holdersByFingerprint.size > 0) {
        const others = new Set()
        for (const t of cluster) {
          const fp = turnDedupFingerprint(t)
          const holders = fp ? holdersByFingerprint.get(fp) : null
          if (!holders) continue
          for (const otherSid of holders) {
            if (otherSid && otherSid !== sessionId) others.add(otherSid)
          }
        }
        sharedForkCount = others.size
      }

      const dayInfo = resolveDayInfo(startTs, tzOffsetMin)
      const messages = foldSystemWakeupTurns(cluster, {
        sessionTitle: String(sess.title || ''),
        dayStartMs: dayInfo.dayStartMs,
        dayEndMs: dayInfo.nextDayStartMs,
        tzOffsetMin,
      })
      const foldedWakeupCount = messages.reduce((sum, m) => sum + (m.foldedCount || 0), 0)
      const clusterFilesInfo = collectClusterFiles(cluster)

      blocks.push({
        id,
        groupKey,
        kind: isPhase ? 'phase' : 'raw',
        workspaceId: String(ws.id || ''),
        workspaceName: String(ws.name || ''),
        workspacePath: String(ws.path || ''),
        sessionId,
        sessionTitle: String(sess.title || ''),
        archived: Boolean(sess.archived),
        isLive,
        isSidechat: Boolean(sess.isSidechat),
        isSubagent: Boolean(sess.isSubagent),
        isInternal: Boolean(sess.isInternal),
        forkInfo: normalizedFork,
        sharedForkCount,
        phaseId: isPhase ? String(run.phase.phaseId) : null,
        phaseType: isPhase ? normalizePhaseType(run.phase.phaseType) : 'none',
        title: isPhase
          ? clampChars(run.phase.title18 || sess.title || '未命名阶段', RAW_TITLE_MAX_CHARS)
          : deriveRawTitle(cluster, sess.title),
        snippet: isPhase
          ? clampChars(run.phase.oneLine36 || run.phase.recap200 || '', RAW_SNIPPET_MAX_CHARS)
          : deriveRawSnippet(cluster, summariesBySeq, Boolean(sess.running)),
        messages,
        messageCount: messages.length,
        foldedWakeupCount,
        files: clusterFilesInfo.files,
        date,
        startTs,
        endTs,
        startMin,
        endMin,
        durationMin,
        turnCount,
        firstTurn,
        firstSeq,
        startSeq: minStartSeq,
        endSeq: maxEndSeq,
        fileCount: clusterFilesInfo.fileCount,
        partIdx: effPartIdx,
        partTotal: effPartTotal,
        isShort,
      })
    }
  }

  return blocks
}

/**
 * Union overlapping `[startMin, endMin]` intervals per date to compute true net investment
 * vs raw cumulative session duration and parallel overlap minutes.
 */
export function computeDurationStats(blocks) {
  const list = Array.isArray(blocks) ? blocks : []
  const byDate = new Map()
  let rawMinutes = 0

  for (const b of list) {
    if (!b || typeof b !== 'object') continue
    const date = String(b.date || '')
    const s = Math.max(0, Math.min(1439, Number(b.startMin) || 0))
    const e = Math.min(1440, Math.max(s + 1, Number(b.endMin) || s + 1))
    rawMinutes += e - s
    if (!byDate.has(date)) byDate.set(date, [])
    byDate.get(date).push([s, e])
  }

  let netMinutes = 0
  for (const intervals of byDate.values()) {
    intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    let curStart = intervals[0][0]
    let curEnd = intervals[0][1]
    for (let i = 1; i < intervals.length; i += 1) {
      const [s, e] = intervals[i]
      if (s <= curEnd) {
        if (e > curEnd) curEnd = e
      } else {
        netMinutes += curEnd - curStart
        curStart = s
        curEnd = e
      }
    }
    netMinutes += curEnd - curStart
  }

  return {
    netMinutes,
    rawMinutes,
    overlapMinutes: Math.max(0, rawMinutes - netMinutes),
  }
}

/**
 * Visual-bottom column packing for a single day's blocks.
 * Guarantees short blocks rendered at MIN_BLOCK_PX (42px + 2px gap ≈ 40m at 66px/h) never overlap vertically.
 */
export function packDayBlocks(items, minVisualMinutes = DEFAULT_MIN_VISUAL_MINUTES) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return []
  const minVis = Math.max(1, Number(minVisualMinutes) || DEFAULT_MIN_VISUAL_MINUTES)

  const sorted = list
    .map((item) => {
      const startMin = Math.max(0, Math.min(1439, Number(item.startMin) || 0))
      const endMin = Math.min(1440, Math.max(startMin + 1, Number(item.endMin) || startMin + 1))
      const effEnd = Math.max(endMin, startMin + minVis)
      return { item, startMin, endMin, effEnd }
    })
    .sort(
      (a, b) =>
        a.startMin - b.startMin ||
        b.endMin - b.startMin - (a.endMin - a.startMin) ||
        String(a.item.id || '').localeCompare(String(b.item.id || '')),
    )

  const out = []
  let idx = 0
  while (idx < sorted.length) {
    const cluster = [sorted[idx]]
    let maxEff = sorted[idx].effEnd
    idx += 1
    while (idx < sorted.length && sorted[idx].startMin < maxEff) {
      cluster.push(sorted[idx])
      if (sorted[idx].effEnd > maxEff) maxEff = sorted[idx].effEnd
      idx += 1
    }

    const colEnds = []
    const assigned = []
    for (const entry of cluster) {
      let col = colEnds.findIndex((end) => end <= entry.startMin)
      if (col < 0) {
        col = colEnds.length
        colEnds.push(entry.effEnd)
      } else {
        colEnds[col] = entry.effEnd
      }
      assigned.push({ item: entry.item, col })
    }
    const totalCols = Math.max(1, colEnds.length)
    for (const a of assigned) {
      out.push(Object.assign({}, a.item, { col: a.col, totalCols }))
    }
  }
  return out
}

/**
 * Deduplicate `(workspaceId, phaseType)` pairs per ISO date for 0ms client mini-month dots.
 */
export function buildMonthPips(blocks) {
  const list = Array.isArray(blocks) ? blocks : []
  const byDate = {}
  const seenByDate = new Map()

  for (const b of list) {
    if (!b || !b.date) continue
    const date = String(b.date)
    const workspaceId = String(b.workspaceId || '')
    const phaseType = String(b.phaseType || 'none')
    const key = `${workspaceId}|${phaseType}`
    if (!seenByDate.has(date)) {
      seenByDate.set(date, new Set())
      byDate[date] = []
    }
    const set = seenByDate.get(date)
    if (!set.has(key)) {
      set.add(key)
      byDate[date].push({ workspaceId, phaseType })
    }
  }
  return byDate
}

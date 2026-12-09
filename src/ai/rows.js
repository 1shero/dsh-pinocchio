// Pure helpers for conversation rows: segmentation, labels, token usage, diffs.
import { formatTokens } from '../core/format.js'
import { computeLineDiffCounts } from '../core/ai-text-diff.js'

export function rowHasText(row) {
  if (!row || row.kind !== 'assistant') return false
  return blocksHaveText(row)
}

function blocksHaveText(row) {
  if (!row || !Array.isArray(row.blocks)) return false
  return row.blocks.some((block) => block && block.type === 'text' && String(block.text || '').trim().length > 0)
}

function blocksHaveReasoning(row) {
  if (!row || !Array.isArray(row.blocks)) return false
  return row.blocks.some((block) => block && block.type === 'reasoning' && String(block.text || '').trim().length > 0)
}

// Turn attribution for rows that carry no `turn` field of their own.
//
// The reducer already stores `turn` on assistant and notice rows (and, after
// the P1 native-alignment work, on tool rows from the Host frame). Legacy or
// synthetic rows can still arrive without it. Walk the stream once forward
// (the latest known turn) and once backward (the next known turn) so a tool
// call before its assistant message still joins the right turn. A user row is
// a hard boundary: rows after it never inherit the previous turn and rows
// before it never inherit the next one, which keeps a tool-only turn with no
// turn evidence at 0 instead of merging two turns. This is a display-side
// approximation over existing rows only; it never invents Host fields.
function effectiveTurns(rows) {
  const out = new Array(rows.length).fill(0)
  let current = 0
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    const kind = rowKind(row)
    if (kind === 'user' || kind === 'turn-trigger') {
      current = 0
      continue
    }
    const own = Number(row.turn)
    if (Number.isFinite(own) && own > 0) {
      current = own
      out[index] = own
      continue
    }
    if (kind === 'assistant' || kind === 'notice' || isProcessRow(row, kind)) out[index] = current
  }
  let next = 0
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    const kind = rowKind(row)
    if (kind === 'user' || kind === 'turn-trigger') {
      next = 0
      continue
    }
    const own = Number(row.turn)
    if (Number.isFinite(own) && own > 0) {
      next = own
      continue
    }
    if (out[index] === 0 && (kind === 'assistant' || isProcessRow(row, kind))) out[index] = next
  }
  return out
}

export function segmentRows(rows) {
  const segments = []
  let group = null
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue
    const isProcess = row.kind === 'tool' || row.kind === 'context' || (row.kind === 'assistant' && !rowHasText(row))
    if (isProcess) {
      if (!group) {
        group = { type: 'process', key: 'process:' + row.key, rows: [] }
        segments.push(group)
      }
      group.rows.push(row)
      continue
    }
    group = null
    segments.push({ type: 'row', key: row.key, row })
  }
  return segments
}

// ---------------------------------------------------------------------------
// deriveRows: pure row model consumed by the conversation view.
//
// Input rows come from the conversation reducer in log order, optionally mixed
// with optimistic (pending) and interactive (approval/question) rows pushed by
// other features. The function never mutates its input and never reads React,
// the DOM or global state.
//
// Derived kinds:
//   user | pending | assistant | tool | tool-group | process | notice |
//   approval | question | change | artifact
//
// Ordering:
//   - stream rows keep their input order;
//   - approval/question rows without a positive `seq` are floating and move to
//     the tail, followed by pending rows (also floating, in input order);
//   - a pending row whose requestId already has a user echo is dropped.
//
// Keys never use array indexes:
//   - log rows keep their existing `row.key` (`seq:<n>` / `call:<id>`);
//   - approval/question/pending use `approval:<eventId>`,
//     `question:<eventId>`, `pending:<requestId>`;
//   - a process/tool group key comes from its LAST member key
//     (`process:<last member key>`, `toolgroup:<last tool key>`), never from the
//     first member, so prepending older rows that rewrite the first member
//     cannot change the group identity. `memberKeys` is exposed for callers
//     that need to reconcile a run extended at its tail.
//
// Folding:
//   - consecutive tool rows merge into a `tool-group` at >= threshold;
//   - a finished-turn run of process rows (tool calls plus assistant rows
//     without text) folds into one `process` row;
//   - while `busy`/`activeTurn`, only the trailing run stays expanded so
//     running rows remain visible.
//
// Options:
//   toolGroupThreshold (3)  merge consecutive tools at this run length; <2
//                           disables grouping
//   foldProcess (true)      fold finished-turn process runs
//   busy (false)            a turn is still running
//   activeTurn (null)       turn number still running (narrows `busy`)
// ---------------------------------------------------------------------------

const DEFAULT_TOOL_GROUP_THRESHOLD = 3

export function deriveRows(rows, options) {
  const config = deriveOptions(options)
  const input = Array.isArray(rows) ? rows : []
  const stream = []
  const floating = []
  const pending = []

  for (const row of input) {
    if (!row || typeof row !== 'object') continue
    const kind = rowKind(row)
    if (!kind) continue
    if (kind === 'pending') {
      pending.push(row)
      continue
    }
    if ((kind === 'approval' || kind === 'question') && !hasSeq(row)) {
      floating.push(row)
      continue
    }
    stream.push(row)
  }

  // A pending bubble is the optimistic copy of a user message; once the echo
  // carries the same requestId the committed row is the only one to show.
  const echoedRequests = new Set()
  for (const row of stream) {
    if (rowKind(row) !== 'user') continue
    const requestId = requestIdOf(row)
    if (requestId) echoedRequests.add(requestId)
  }

  // Display-side turn attribution for rows that lack their own `turn` field.
  // Rows that already carry a positive turn are untouched.
  const turns = effectiveTurns(stream)

  const derived = []
  let processAtoms = []
  let turnContext = 0
  let runContextTurn = 0

  const flushProcess = (isTail) => {
    if (processAtoms.length === 0) return
    const atoms = processAtoms
    processAtoms = []
    const runTurn = turnOfAtoms(atoms) || runContextTurn
    const live = isLiveRun(isTail, runTurn, config)
    const members = buildProcessMembers(atoms, config.toolGroupThreshold)
    if (config.foldProcess && (!live || config.foldLiveProcess)) {
      derived.push(makeProcessRow(atoms, members, runTurn, live))
    } else {
      for (const member of members) derived.push(member)
    }
    runContextTurn = 0
  }

  for (let index = 0; index < stream.length; index += 1) {
    const row = stream[index]
    const kind = rowKind(row)
    const turn = turns[index] || 0
    if (isProcessRow(row, kind)) {
      if (processAtoms.length === 0) runContextTurn = turn || turnContext
      processAtoms.push({ row, kind, key: stableKeyOf(row, kind), turn })
      if (kind === 'assistant' && turn > 0) turnContext = turn
      continue
    }
    // Native `process-groups.ts`: an Assistant step carrying BOTH reasoning and
    // reply text splits into two parts — reasoning joins the preceding process
    // run (or forms `已完成分析` and anchors `turn-process` above intermediate
    // replies), while the reply stays visible outside the process group with
    // the original row key intact.
    if (kind === 'assistant' && blocksHaveText(row) && blocksHaveReasoning(row)) {
      const reasoningBlocks = row.blocks.filter(
        (block) => block && block.type === 'reasoning' && String(block.text || '').trim().length > 0,
      )
      const replyBlocks = row.blocks.filter((block) => !block || block.type !== 'reasoning')
      const baseKey = stableKeyOf(row, kind)
      const reasoningKey = baseKey + ':reasoning'
      if (processAtoms.length === 0) runContextTurn = turn || turnContext
      processAtoms.push({
        row: Object.assign({}, row, { key: reasoningKey, blocks: reasoningBlocks, groupPart: 'reasoning' }),
        kind: 'assistant',
        key: reasoningKey,
        turn,
      })
      if (turn > 0) turnContext = turn
      flushProcess(false)
      derived.push(
        derivedRow(Object.assign({}, row, { blocks: replyBlocks, groupPart: 'response' }), kind, baseKey, turn),
      )
      continue
    }
    flushProcess(false)
    // A user message or turn-trigger opens a new turn; without an assistant row yet its number
    // is unknown, which keeps a tool-only trailing run from folding while busy.
    if (kind === 'user' || kind === 'turn-trigger') turnContext = 0
    else if (kind === 'assistant' && turn > 0) turnContext = turn
    derived.push(derivedRow(row, kind, stableKeyOf(row, kind), turn))
  }
  flushProcess(true)

  for (const row of floating) {
    const kind = rowKind(row)
    derived.push(derivedRow(row, kind, stableKeyOf(row, kind)))
  }

  const seenPending = new Set()
  for (const row of pending) {
    const requestId = requestIdOf(row)
    if (requestId && echoedRequests.has(requestId)) continue
    if (requestId && seenPending.has(requestId)) continue
    if (requestId) seenPending.add(requestId)
    derived.push(derivedRow(row, 'pending', stableKeyOf(row, 'pending')))
  }

  return derived
}

function deriveOptions(options) {
  const source = options && typeof options === 'object' ? options : {}
  const threshold = Number(source.toolGroupThreshold)
  const activeTurn = Number(source.activeTurn)
  return {
    toolGroupThreshold: Number.isFinite(threshold) ? Math.floor(threshold) : DEFAULT_TOOL_GROUP_THRESHOLD,
    foldProcess: source.foldProcess !== false,
    foldLiveProcess: source.foldLiveProcess === true,
    busy: source.busy === true,
    activeTurn: Number.isFinite(activeTurn) && activeTurn > 0 ? activeTurn : null,
  }
}

function rowKind(row) {
  return String(row.kind || row.type || '')
}

function hasSeq(row) {
  const seq = Number(row && row.seq)
  return Number.isFinite(seq) && seq > 0
}

function isProcessRow(row, kind) {
  if (kind === 'tool' || kind === 'context') return true
  if (kind === 'assistant') return !blocksHaveText(row)
  return false
}

function turnOfAtoms(atoms) {
  for (const atom of atoms) {
    const turn = Number(atom.turn) || Number(atom.row.turn)
    if (Number.isFinite(turn) && turn > 0) return turn
  }
  return 0
}

function isLiveRun(isTail, runTurn, config) {
  if (!config.busy && !config.activeTurn) return false
  if (!isTail) return false
  // A trailing run that belongs to an older, finished turn still folds.
  if (config.activeTurn && runTurn > 0 && runTurn !== config.activeTurn) return false
  return true
}

function requestIdOf(row) {
  if (!row) return ''
  if (row.requestId !== undefined && row.requestId !== null && row.requestId !== '') return String(row.requestId)
  const request = row.request
  if (request && typeof request === 'object') {
    if (request.requestId !== undefined && request.requestId !== null && request.requestId !== '')
      return String(request.requestId)
    if (request.id !== undefined && request.id !== null && request.id !== '') return String(request.id)
  }
  return ''
}

function eventIdOf(row, kind) {
  if (!row) return ''
  if (row.eventId !== undefined && row.eventId !== null && row.eventId !== '') return String(row.eventId)
  const payload = row[kind]
  if (
    payload &&
    typeof payload === 'object' &&
    payload.eventId !== undefined &&
    payload.eventId !== null &&
    payload.eventId !== ''
  ) {
    return String(payload.eventId)
  }
  if (row.id !== undefined && row.id !== null && row.id !== '') return String(row.id)
  return ''
}

function callIdOf(row) {
  if (!row) return ''
  if (row.callId !== undefined && row.callId !== null && row.callId !== '') return String(row.callId)
  if (row.toolCallId !== undefined && row.toolCallId !== null && row.toolCallId !== '') return String(row.toolCallId)
  if (
    row.call &&
    typeof row.call === 'object' &&
    row.call.id !== undefined &&
    row.call.id !== null &&
    row.call.id !== ''
  ) {
    return String(row.call.id)
  }
  return ''
}

function artifactIdOf(row) {
  if (!row) return ''
  if (row.artifactId !== undefined && row.artifactId !== null && row.artifactId !== '') return String(row.artifactId)
  if (
    row.artifact &&
    typeof row.artifact === 'object' &&
    row.artifact.id !== undefined &&
    row.artifact.id !== null &&
    row.artifact.id !== ''
  ) {
    return String(row.artifact.id)
  }
  if (row.id !== undefined && row.id !== null && row.id !== '') return String(row.id)
  return ''
}

/** Deterministic content fallback for legacy rows that carry no id at all. */
function fingerprint(row) {
  const parts = []
  for (const field of ['kind', 'type', 'text', 'name', 'status', 'callId', 'eventId', 'id', 'turn', 'tone']) {
    const value = row[field]
    if (value !== undefined && value !== null && value !== '') parts.push(field + '=' + String(value))
  }
  if (Array.isArray(row.blocks)) {
    for (const block of row.blocks) {
      if (!block || typeof block !== 'object') continue
      parts.push(String(block.type || '') + ':' + String(block.text || block.callId || ''))
    }
  }
  if (row.arguments) parts.push('arguments=' + String(row.arguments))
  const text = parts.join('\u0001')
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function fallbackKey(row, kind) {
  if (row.id !== undefined && row.id !== null && row.id !== '') return kind + ':' + String(row.id)
  if (hasSeq(row)) return kind + ':seq:' + Number(row.seq)
  return kind + ':h' + fingerprint(row)
}

function stableKeyOf(row, kind) {
  const existing = typeof row.key === 'string' && row.key.length > 0 ? row.key : ''
  // Contract-mandated identities win for the interactive/optimistic rows.
  if (kind === 'pending') {
    const requestId = requestIdOf(row)
    if (requestId) return 'pending:' + requestId
  } else if (kind === 'approval' || kind === 'question') {
    const eventId = eventIdOf(row, kind)
    if (eventId) return kind + ':' + eventId
  }
  if (existing) return existing
  if (kind === 'tool') {
    const callId = callIdOf(row)
    if (callId) return 'call:' + callId
  }
  if (kind === 'change') {
    const turn = Number(row.turn)
    if (Number.isFinite(turn) && turn > 0) return 'change:turn:' + turn
  }
  if (kind === 'artifact') {
    const artifactId = artifactIdOf(row)
    if (artifactId) return 'artifact:' + artifactId
  }
  if (hasSeq(row)) return 'seq:' + Number(row.seq)
  return fallbackKey(row, kind)
}

function derivedRow(row, kind, key, turn) {
  const copy = Object.assign({}, row)
  copy.kind = kind
  copy.key = key
  // Negative turns are not turn evidence: drop them so the row behaves like a
  // row that never carried a turn instead of exposing a value no caller expects.
  if (Number(copy.turn) < 0) delete copy.turn
  // Only positive turn evidence is exposed. Missing data stays missing so the
  // turn-fold layer can fail closed instead of merging unrelated turns.
  if (Number(turn) > 0 && !(Number(copy.turn) > 0)) copy.turn = Number(turn)
  return copy
}

function buildProcessMembers(atoms, threshold) {
  const members = []
  let tools = []
  const flushTools = () => {
    if (tools.length === 0) return
    if (threshold >= 2 && tools.length >= threshold) {
      members.push(makeToolGroup(tools))
    } else {
      for (const tool of tools) members.push(derivedRow(tool.row, 'tool', tool.key, tool.turn))
    }
    tools = []
  }
  for (const atom of atoms) {
    if (atom.kind === 'tool') {
      tools.push(atom)
      continue
    }
    flushTools()
    members.push(derivedRow(atom.row, atom.kind, atom.key, atom.turn))
  }
  flushTools()
  return members
}

function makeToolGroup(toolAtoms) {
  const rows = toolAtoms.map((atom) => derivedRow(atom.row, 'tool', atom.key, atom.turn))
  const memberKeys = rows.map((row) => row.key)
  let status = 'ok'
  if (toolAtoms.some((atom) => atom.row.status === 'error')) status = 'error'
  else if (toolAtoms.some((atom) => atom.row.status !== 'ok')) status = 'running'
  const turn = toolAtoms.reduce((value, atom) => (value > 0 ? value : Number(atom.turn) || 0), 0)
  return Object.assign(
    {
      kind: 'tool-group',
      key: 'toolgroup:' + toolAtoms[toolAtoms.length - 1].key,
      rows,
      memberKeys,
      count: rows.length,
      firstMemberKey: memberKeys[0] || '',
      lastMemberKey: memberKeys[memberKeys.length - 1] || '',
      status,
    },
    turn > 0 ? { turn } : {},
  )
}

function makeProcessRow(atoms, members, turn, live) {
  const toolAtoms = atoms.filter((atom) => atom.kind === 'tool')
  const toolRows = toolAtoms.map((atom) => atom.row)
  const memberKeys = members.map((member) => member.key)
  // The identity keys point at raw session rows (seq:/call:); memberKeys point
  // at what the view renders, which may be a nested tool-group key instead.
  const lastMemberKey = atoms[atoms.length - 1].key
  const row = {
    kind: 'process',
    key: 'process:' + lastMemberKey,
    turn,
    rows: members,
    memberKeys,
    count: members.length,
    toolCount: toolRows.length,
    firstMemberKey: atoms[0].key,
    lastMemberKey,
    stats: groupEditStats(toolRows),
  }
  if (live === true) row.live = true
  return row
}

/**
 * Put rows back in their session order. Live tool/result frames can arrive
 * after an assistant answer that was already in a cached snapshot, and a
 * preloaded page can straddle turn boundaries; appending those frames at the
 * array tail made the newest answer appear above the process rows. Turn is the
 * strongest order when both sides have one; otherwise the event time and seq
 * break ties. The sort is stable, so rows with no timing evidence keep their
 * relative order.
 */
export function chronologicalRows(list) {
  const rows = Array.isArray(list) ? list : []
  if (rows.length <= 1) return rows.slice()

  // Build per-turn time and seq envelopes so turnless rows inherit a total-order
  // key `(effTurn, effTime, effSeq, index)` without violating sort transitivity.
  const turnStats = new Map()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const turn = Number(row.turn) || 0
    if (turn <= 0) continue
    let st = turnStats.get(turn)
    if (!st) {
      st = { turn, minTime: Infinity, maxTime: -Infinity, minSeq: Infinity, maxSeq: -Infinity }
      turnStats.set(turn, st)
    }
    const time = Number(row.time) || 0
    const seq = Number(row.seq) || 0
    if (time > 0) {
      if (time < st.minTime) st.minTime = time
      if (time > st.maxTime) st.maxTime = time
    }
    if (seq > 0) {
      if (seq < st.minSeq) st.minSeq = seq
      if (seq > st.maxSeq) st.maxSeq = seq
    }
  }
  const allTurns = Array.from(turnStats.values()).sort((a, b) => a.turn - b.turn)
  const timedTurns = allTurns.filter((t) => Number.isFinite(t.minTime))
  const seqTurns = allTurns.filter((t) => Number.isFinite(t.minSeq))

  const bracketTurn = (entries, val, minKey, maxKey) => {
    if (entries.length === 0) return null
    if (val < entries[0][minKey]) return entries[0].turn - 0.5
    let chosen = entries[0]
    for (let i = 1; i < entries.length; i += 1) {
      if (entries[i][minKey] <= val) chosen = entries[i]
    }
    return val > chosen[maxKey] ? chosen.turn + 0.5 : chosen.turn
  }

  const rawEffTurn = new Array(rows.length)
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i] || {}
    const turn = Number(row.turn) || 0
    if (turn > 0) {
      rawEffTurn[i] = turn
      continue
    }
    const time = Number(row.time) || 0
    const seq = Number(row.seq) || 0
    if (time > 0 && timedTurns.length > 0) {
      rawEffTurn[i] = bracketTurn(timedTurns, time, 'minTime', 'maxTime')
    } else if (seq > 0 && seqTurns.length > 0) {
      rawEffTurn[i] = bracketTurn(seqTurns, seq, 'minSeq', 'maxSeq')
    } else {
      rawEffTurn[i] = null
    }
  }

  let firstResolved = null
  for (let i = 0; i < rawEffTurn.length; i += 1) {
    if (rawEffTurn[i] !== null) {
      firstResolved = rawEffTurn[i]
      break
    }
  }
  const effTurn = new Array(rows.length)
  let prevTurn = firstResolved !== null ? firstResolved - 0.5 : 0
  for (let i = 0; i < rows.length; i += 1) {
    if (rawEffTurn[i] !== null) {
      effTurn[i] = rawEffTurn[i]
      prevTurn = rawEffTurn[i]
    } else {
      effTurn[i] = prevTurn
    }
  }

  const anchorsByBucket = new Map()
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i] || {}
    const time = Number(row.time) || 0
    const seq = Number(row.seq) || 0
    if (time > 0 && seq > 0) {
      const k = effTurn[i]
      let listBySeq = anchorsByBucket.get(k)
      if (!listBySeq) {
        listBySeq = []
        anchorsByBucket.set(k, listBySeq)
      }
      listBySeq.push({ seq, time })
    }
  }
  for (const listBySeq of anchorsByBucket.values()) {
    listBySeq.sort((a, b) => a.seq - b.seq)
  }

  const prevInBucket = new Map()
  const keyed = rows.map((row, index) => {
    const r = row || {}
    const k = effTurn[index]
    const time = Number(r.time) || 0
    const seq = Number(r.seq) || 0
    const state = prevInBucket.get(k) || { effTime: 0, effSeq: 0 }
    let eTime = time
    if (eTime <= 0) {
      const anchors = seq > 0 ? anchorsByBucket.get(k) : null
      if (anchors && anchors.length > 0) {
        let matched = anchors[0].time
        for (const a of anchors) {
          if (a.seq <= seq) matched = a.time
          else break
        }
        eTime = matched
      } else {
        eTime = state.effTime
      }
    }
    const eSeq = seq > 0 ? seq : state.effSeq
    prevInBucket.set(k, { effTime: eTime, effSeq: eSeq })
    return { row, index, effTurn: k, effTime: eTime, effSeq: eSeq }
  })

  keyed.sort((a, b) => {
    if (a.effTurn !== b.effTurn) return a.effTurn - b.effTurn
    if (a.effTime !== b.effTime) return a.effTime - b.effTime
    if (a.effSeq !== b.effSeq) return a.effSeq - b.effSeq
    return a.index - b.index
  })
  return keyed.map((entry) => entry.row)
}

export function rowUsage(row, turnTokens) {
  // The session log stores one TokenUsage per model call; the number the native
  // UI shows for a turn is the sum across its calls.
  if (turnTokens) return formatTokens(turnTokens)
  const usage = row && row.usage
  if (!usage) return ''
  const total = Number(usage.totalTokens) || (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0)
  return formatTokens(total)
}

export function rowText(row) {
  if (!row) return ''
  if (row.kind === 'user') return String(row.text || '')
  if (row.kind === 'assistant') {
    if (!Array.isArray(row.blocks)) return ''
    return row.blocks
      .filter((block) => block && block.type === 'text')
      .map((block) => String(block.text || ''))
      .join('\n\n')
  }
  return ''
}

/**
 * Parsed tool-call arguments for one row.
 *
 * Already-parsed object arguments pass through unchanged. A missing, blank or
 * non-string value, invalid JSON, `null`, an array or a JSON scalar degrades to
 * `{}`, so callers can read fields without their own guard. Never throws.
 */
export function toolArguments(row) {
  const source = row && typeof row === 'object' ? row : null
  if (!source) return {}
  const raw = source.arguments
  if (raw && typeof raw === 'object') return Array.isArray(raw) ? {} : raw
  if (typeof raw !== 'string' || raw.length === 0) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch (error) {
    return {}
  }
}

function diffFromArguments(args) {
  if (Array.isArray(args.edits) && args.edits.length > 0) {
    let added = 0
    let removed = 0
    let any = false
    for (const sub of args.edits) {
      if (!sub || typeof sub !== 'object') continue
      const before = sub.old_string ?? sub.oldText ?? sub.old ?? ''
      const after = sub.new_string ?? sub.newText ?? sub.new ?? ''
      if (!before && !after) continue
      const diff = computeLineDiffCounts(before, after)
      added += diff.added
      removed += diff.removed
      any = true
    }
    return any ? { added, removed } : null
  }
  const before = args.old_string ?? args.oldText ?? args.old ?? ''
  const after = args.new_string ?? args.newText ?? args.new ?? args.content ?? args.text ?? ''
  if (!before && !after) return null
  return computeLineDiffCounts(before, after)
}

/** Friendly title for a tool call; names observed from the live session. */
export function toolSummary(row) {
  const source = row && typeof row === 'object' ? row : {}
  const args = toolArguments(source)
  const path = typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : ''
  const short = path ? path.split(/[\\/]/).pop() : ''
  switch (source.name) {
    case 'write':
      return { title: '写入文件', detail: short }
    case 'edit':
      return { title: '已编辑文件', detail: short }
    case 'read':
      return { title: '读取文件', detail: short }
    case 'glob':
      return { title: '搜索文件', detail: String(args.pattern || '') }
    case 'grep':
      return { title: '搜索内容', detail: String(args.pattern || '') }
    case 'pwsh':
      return { title: '运行命令', detail: String(args.command || args.script || '').slice(0, 80) }
    default:
      return { title: source.name || 'tool', detail: '' }
  }
}

/** Added/removed line counts for a file-mutating tool call. */
export function toolDiff(row) {
  return diffFromArguments(toolArguments(row))
}

/** Aggregate file edits inside one process group, like the host's summary. */
export function groupEditStats(rows) {
  let files = 0
  let added = 0
  let removed = 0
  const seen = new Set()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.kind !== 'tool') continue
    // Parse once per row: the path and the diff read the same arguments.
    const args = toolArguments(row)
    const diff = diffFromArguments(args)
    if (!diff) continue
    const path = String(args.path || args.file_path || '')
    if (!seen.has(path || row.key)) {
      seen.add(path || row.key)
      files += 1
    }
    added += diff.added
    removed += diff.removed
  }
  return files > 0 ? { files, added, removed } : null
}

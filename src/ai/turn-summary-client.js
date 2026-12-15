/**
 * Client-side Wave 1 turn-summary state controller, pure UTF-8 SHA-1 helper,
 * and timeline turn extraction helpers. Zero module-level mutable state.
 */
import { rowText } from './rows.js'

export const AUTO_COMPRESS_MIN_CHARS = 400
export const USER_AUTO_FOLD_CHARS = 300
export const TITLE_MAX_CHARS = 30
const BATCH_POLL_MS = 900
const TRAILING_PUNCT_RE = /[。！？；，、.!?;:：·…\s]+$/u
const LEADING_DECOR_RE = /^[\s#*>`\-•·]+/u
const SENTENCE_END_CHARS = Object.freeze({ '。': 1, '！': 1, '？': 1, '!': 1, '?': 1 })
const BREAK_CHARS = Object.freeze({
  '。': 1,
  '！': 1,
  '？': 1,
  '；': 1,
  '，': 1,
  '、': 1,
  ',': 1,
  ';': 1,
  '.': 1,
  ' ': 1,
})
const OPEN_TO_CLOSE = Object.freeze({
  '（': '）',
  '(': ')',
  '「': '」',
  '『': '』',
  '《': '》',
  '【': '】',
  '[': ']',
})
const CLOSE_BRACKETS = Object.freeze({
  '）': 1,
  ')': 1,
  '」': 1,
  '』': 1,
  '》': 1,
  '】': 1,
  ']': 1,
})

function encodeUtf8(str) {
  const input = String(str == null ? '' : str)
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(input)
  }
  const out = []
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000
        i += 1
      }
    }
    if (code < 0x80) {
      out.push(code)
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    } else {
      out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    }
  }
  return Uint8Array.from(out)
}

/**
 * Pure synchronous RFC 3174 UTF-8 SHA-1 returning lowercase 40-char hex.
 * Byte-for-byte identical to Node `crypto.createHash('sha1').update(s, 'utf8').digest('hex')`.
 */
export function sha1HexUtf8(text) {
  const bytes = encodeUtf8(text)
  const bitLen = bytes.length * 8
  const paddedLen = ((bytes.length + 9 + 63) >> 6) << 6
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  const hiBits = Math.floor(bitLen / 0x100000000)
  const loBits = bitLen >>> 0
  view.setUint32(paddedLen - 8, hiBits, false)
  view.setUint32(paddedLen - 4, loBits, false)

  let h0 = 0x67452301
  let h1 = 0xefcdab89
  let h2 = 0x98badcfe
  let h3 = 0x10325476
  let h4 = 0xc3d2e1f0
  const w = new Int32Array(80)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getInt32(offset + i * 4, false)
    }
    for (let i = 16; i < 80; i += 1) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]
      w[i] = (x << 1) | (x >>> 31)
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4

    for (let i = 0; i < 80; i += 1) {
      let f = 0
      let k = 0
      if (i < 20) {
        f = (b & c) | (~b & d)
        k = 0x5a827999
      } else if (i < 40) {
        f = b ^ c ^ d
        k = 0x6ed9eba1
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d)
        k = 0x8f1bbcdc
      } else {
        f = b ^ c ^ d
        k = 0xca62c1d6
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0
      e = d
      d = c
      c = (b << 30) | (b >>> 2)
      b = a
      a = temp
    }
    h0 = (h0 + a) | 0
    h1 = (h1 + b) | 0
    h2 = (h2 + c) | 0
    h3 = (h3 + d) | 0
    h4 = (h4 + e) | 0
  }

  const hex = (n) => (n >>> 0).toString(16).padStart(8, '0')
  return hex(h0) + hex(h1) + hex(h2) + hex(h3) + hex(h4)
}

export function normalizeTurnText(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .trim()
}

export function turnAnswerHash(text, hashCache = null) {
  const normalized = normalizeTurnText(text)
  if (!normalized) return sha1HexUtf8('')
  if (hashCache && typeof hashCache.get === 'function') {
    const hit = hashCache.get(normalized)
    if (hit !== undefined) return hit
    const computed = sha1HexUtf8(normalized)
    if (typeof hashCache.set === 'function') {
      if (hashCache.size >= 512 && typeof hashCache.clear === 'function') hashCache.clear()
      hashCache.set(normalized, computed)
    }
    return computed
  }
  return sha1HexUtf8(normalized)
}

function cleanLine(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>)\s+/u, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function clampTitle30(rawLine) {
  const cleaned = cleanLine(rawLine).replace(LEADING_DECOR_RE, '').replace(TRAILING_PUNCT_RE, '').trim()
  if (!cleaned) return ''
  const chars = Array.from(cleaned)
  if (chars.length <= TITLE_MAX_CHARS) return cleaned

  const limit = TITLE_MAX_CHARS - 1
  const stack = []
  let bestSentenceEnd = -1
  let bestClauseBreak = -1

  for (let i = 0; i < limit; i += 1) {
    const ch = chars[i]
    if (OPEN_TO_CLOSE[ch]) {
      stack.push({ close: OPEN_TO_CLOSE[ch], index: i })
    } else if (CLOSE_BRACKETS[ch] && stack.length > 0 && stack[stack.length - 1].close === ch) {
      stack.pop()
    }
    if (stack.length === 0) {
      if (SENTENCE_END_CHARS[ch] && i >= 8) {
        bestSentenceEnd = i
      } else if (BREAK_CHARS[ch] && i >= 12) {
        if (!(ch === '.' && i > 0 && i + 1 < chars.length && /\d/.test(chars[i - 1]) && /\d/.test(chars[i + 1]))) {
          bestClauseBreak = i
        }
      }
    }
  }
  if (stack.length === 0 && SENTENCE_END_CHARS[chars[limit]]) {
    bestSentenceEnd = limit
  }

  if (bestSentenceEnd >= 8) {
    const sent = chars.slice(0, bestSentenceEnd).join('').replace(TRAILING_PUNCT_RE, '').trim()
    if (sent) return sent
  }

  if (stack.length > 0) {
    const openIdx = stack[0].index
    if (openIdx >= 8) {
      const before = chars.slice(0, openIdx).join('').replace(TRAILING_PUNCT_RE, '').trim()
      if (before) return before + '…'
    }
  }

  if (bestClauseBreak >= 12) {
    const clause = chars.slice(0, bestClauseBreak).join('').replace(TRAILING_PUNCT_RE, '').trim()
    if (clause) return clause + '…'
  }

  let cut = limit
  if (/[A-Za-z0-9]/.test(chars[limit - 1]) && /[A-Za-z0-9]/.test(chars[limit])) {
    for (let i = limit - 1; i >= 18; i -= 1) {
      if (chars[i] === ' ') {
        cut = i
        break
      }
    }
  }
  const head = chars.slice(0, cut).join('').replace(TRAILING_PUNCT_RE, '').trim()
  return (head || chars.slice(0, limit).join('')) + '…'
}

function firstNonEmptyLine(text) {
  const normalized = normalizeTurnText(text)
  if (!normalized) return ''
  for (const raw of normalized.split('\n')) {
    const trimmed = raw.trim()
    if (!trimmed || /^(```|~~~)/.test(trimmed)) continue
    const cleaned = cleanLine(trimmed).replace(LEADING_DECOR_RE, '').trim()
    if (cleaned) return cleaned
  }
  return ''
}

/** Deterministic <=30-char fallback title from the first sentence of a reply (bracket-safe). */
export function fallbackTitle22(text) {
  const first = firstNonEmptyLine(text)
  if (!first) return ''
  // Take first top-level sentence (depth === 0) if one exists.
  const chars = Array.from(first)
  const stack = []
  let sentenceEnd = -1
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]
    if (OPEN_TO_CLOSE[ch]) {
      stack.push(OPEN_TO_CLOSE[ch])
    } else if (CLOSE_BRACKETS[ch] && stack.length > 0 && stack[stack.length - 1] === ch) {
      stack.pop()
    } else if (stack.length === 0 && SENTENCE_END_CHARS[ch]) {
      sentenceEnd = i
      break
    }
  }
  const sentence = sentenceEnd >= 0 ? chars.slice(0, sentenceEnd).join('') : first
  return clampTitle30(sentence || first)
}

function hasUnclosedBracket(text) {
  const stack = []
  for (const ch of Array.from(String(text || ''))) {
    if (OPEN_TO_CLOSE[ch]) stack.push(OPEN_TO_CLOSE[ch])
    else if (CLOSE_BRACKETS[ch] && stack.length > 0 && stack[stack.length - 1] === ch) stack.pop()
  }
  return stack.length > 0
}

/**
 * Resolve the display title (<=30 chars) for a turn, transparently upgrading
 * previously cached 22-char titles when `summary200`'s first line holds the
 * fuller <=30-char headline or repairs an old mid-bracket cut.
 */
export function resolveDisplayTitle(cachedTitle, summary200, fullText) {
  const cached = String(cachedTitle || '').trim()
  const summaryLine = firstNonEmptyLine(summary200)
  const fromSummary = summaryLine ? clampTitle30(summaryLine) : ''
  if (fromSummary) {
    if (!cached) return fromSummary
    const cachedCore = cached.replace(/…$/, '').trim()
    const summaryCore = fromSummary.replace(/…$/, '').trim()
    if (cachedCore && summaryCore.startsWith(cachedCore) && summaryCore.length > cachedCore.length) {
      return fromSummary
    }
    if (
      cachedCore &&
      hasUnclosedBracket(cached) &&
      !hasUnclosedBracket(fromSummary) &&
      summaryLine.startsWith(cachedCore)
    ) {
      return fromSummary
    }
  }
  if (cached) return clampTitle30(cached)
  return fallbackTitle22(fullText)
}

function firstUserLine(text) {
  const normalized = normalizeTurnText(text)
  if (!normalized) return ''
  const line = normalized.split('\n').find((l) => l.trim()) || ''
  const cleaned = line.replace(/\s+/g, ' ').trim()
  const chars = Array.from(cleaned)
  return chars.length <= 48 ? cleaned : chars.slice(0, 48).join('') + '…'
}

/**
 * Extract ordered canonical turn entries for Timeline and Hybrid Search from the
 * current loaded conversation window. Pure function.
 */
export function extractTimelineTurns({
  derivedRows,
  turnTails,
  getSummary,
  changedMeta,
  phases,
  hasEarlierHistory,
  hashCache = null,
}) {
  const rows = Array.isArray(derivedRows) ? derivedRows : []
  const tails = turnTails && Array.isArray(turnTails.tails) ? turnTails.tails : []
  const tailByAnchor = new Map()
  for (const tail of tails) {
    if (tail && tail.anchorKey) tailByAnchor.set(tail.anchorKey, tail)
  }

  const createdByTurn = new Map()
  const modifiedByTurn = new Map()
  const recordToolFile = (row) => {
    if (!row || typeof row !== 'object') return
    if (row.kind === 'tool') {
      const turnNum = Number(row.turn) || 0
      const name = String(row.name || '').toLowerCase()
      if (turnNum <= 0 || !name) return
      let args = null
      if (row.arguments && typeof row.arguments === 'object') args = row.arguments
      else if (typeof row.arguments === 'string' && row.arguments.trim().startsWith('{')) {
        try {
          args = JSON.parse(row.arguments)
        } catch {
          args = null
        }
      }
      const fp = String((args && (args.path || args.file_path || args.filePath)) || '').trim()
      if (!fp) return
      if (name === 'write' || name === 'write_file') {
        if (!createdByTurn.has(turnNum)) createdByTurn.set(turnNum, [])
        const arr = createdByTurn.get(turnNum)
        if (!arr.includes(fp)) arr.push(fp)
      } else if (name === 'edit' || name === 'edit_file' || name === 'apply_patch') {
        if (!modifiedByTurn.has(turnNum)) modifiedByTurn.set(turnNum, [])
        const arr = modifiedByTurn.get(turnNum)
        if (!arr.includes(fp)) arr.push(fp)
      }
    } else if (Array.isArray(row.rows)) {
      for (const child of row.rows) recordToolFile(child)
    }
  }
  for (const r of rows) recordToolFile(r)

  const NON_SPLITTABLE_TRIGGERS = {
    'subagent-settled': 1,
    'agent-message': 1,
    'team-message': 1,
    'tool-jobs': 1,
    goal: 1,
  }
  const out = []
  let lastUserText = ''
  let lastUserTime = 0
  let lastTriggerKind = 'human'
  let segStartSeq = 0
  const seenTailKeys = new Set()

  const maxRowSeq = (r) => {
    let m = Number(r && r.seq) || 0
    if (r && Array.isArray(r.rows)) {
      for (const c of r.rows) {
        const cs = Number(c && c.seq) || 0
        if (cs > m) m = cs
      }
    }
    return m
  }

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (row.kind === 'user' || row.kind === 'turn-trigger') {
      const rSeq = Number(row.seq) || 0
      if (!segStartSeq && rSeq > 0) segStartSeq = rSeq
      lastUserText = rowText(row) || String(row.text || '')
      lastUserTime = Number(row.time) || 0
      const sk =
        row.kind === 'turn-trigger' && row.source && typeof row.source === 'object'
          ? String(row.source.kind || row.source.type || 'subagent-settled')
          : row.kind === 'turn-trigger'
            ? 'subagent-settled'
            : 'human'
      lastTriggerKind = sk || 'human'
      continue
    }
    const tail = tailByAnchor.get(row.key)
    if (tail && !seenTailKeys.has(tail.key)) {
      seenTailKeys.add(tail.key)
      const fullText = normalizeTurnText(tail.text)
      if (!fullText) continue
      const seq = Number(tail.seq) || 0
      const startSeq = segStartSeq > 0 && (seq <= 0 || segStartSeq <= seq) ? segStartSeq : seq
      const endSeq = Math.max(seq, maxRowSeq(row), startSeq)
      const hash = turnAnswerHash(fullText, hashCache)
      const cached = typeof getSummary === 'function' && seq > 0 ? getSummary(seq, hash) : null
      const ready = Boolean(cached && cached.status === 'ready' && cached.summary200)
      const hostTurn = Number(tail.turn) || 0
      const ownsTurnChanges = tail.isFinalTurnTail !== false
      const meta = ownsTurnChanges
        ? (changedMeta && typeof changedMeta.get === 'function' ? changedMeta.get(tail.turn) || null : null) ||
          (tail.fallbackChanges && tail.fallbackChanges.total > 0
            ? {
                total: tail.fallbackChanges.total,
                added: tail.fallbackChanges.added || 0,
                deleted: tail.fallbackChanges.deleted || 0,
                files: Array.isArray(tail.fallbackChanges.files)
                  ? tail.fallbackChanges.files
                      .map((f) => (typeof f === 'string' ? f : String((f && f.path) || '')))
                      .filter(Boolean)
                  : [],
              }
            : null)
        : null
      const turnNum = hostTurn || out.length + 1
      const cFiles = ownsTurnChanges ? createdByTurn.get(turnNum) || [] : []
      const mFiles = ownsTurnChanges ? (modifiedByTurn.get(turnNum) || []).slice() : []
      if (meta && Array.isArray(meta.files)) {
        for (const f of meta.files) {
          const fp = typeof f === 'string' ? f : String((f && (f.path || f.display)) || '')
          if (fp && !cFiles.includes(fp) && !mFiles.includes(fp)) mFiles.push(fp)
        }
      }
      out.push({
        turn: turnNum,
        hostTurn,
        startSeq,
        seq,
        endSeq,
        anchorKey: tail.lastTextAnchorKey || tail.anchorKey || row.key,
        tailKey: tail.key,
        userText: lastUserText,
        userExcerpt: firstUserLine(lastUserText),
        triggerKind: lastTriggerKind,
        nonSplittable: Boolean(NON_SPLITTABLE_TRIGGERS[lastTriggerKind]),
        fullText,
        answerHash: hash,
        title22: resolveDisplayTitle(ready ? cached.title22 : '', ready ? cached.summary200 : '', fullText),
        summary200: ready ? cached.summary200 : '',
        status: cached ? cached.status : 'idle',
        hasCache: ready,
        isLong: fullText.length > AUTO_COMPRESS_MIN_CHARS,
        singleAssistantBlock: tail.singleAssistantBlock === true,
        time: Number(tail.time) || lastUserTime || 0,
        changedCount: meta ? Number(meta.total) || 0 : 0,
        added: meta ? Number(meta.added) || 0 : 0,
        deleted: meta ? Number(meta.deleted) || 0 : 0,
        changedFiles: meta && Array.isArray(meta.files) ? meta.files.slice() : [],
        createdFiles: cFiles.slice(),
        modifiedFiles: mFiles,
        commits: Array.isArray(tail.commits) ? tail.commits.slice() : [],
      })
      segStartSeq = 0
      continue
    }
    // Untagged standalone assistant reply (not grouped into any turn tail).
    if (row.kind === 'assistant' && !(turnTails && turnTails.members && turnTails.members.has(row.key))) {
      const fullText = normalizeTurnText(rowText(row))
      if (fullText) {
        const seq = Number(row.seq) || 0
        const startSeq = segStartSeq > 0 && (seq <= 0 || segStartSeq <= seq) ? segStartSeq : seq
        const hostTurn = Number(row.turn) || 0
        const hash = turnAnswerHash(fullText, hashCache)
        const cached = typeof getSummary === 'function' && seq > 0 ? getSummary(seq, hash) : null
        const ready = Boolean(cached && cached.status === 'ready' && cached.summary200)
        out.push({
          turn: hostTurn || out.length + 1,
          hostTurn,
          startSeq,
          seq,
          endSeq: Math.max(seq, startSeq),
          anchorKey: row.key,
          tailKey: row.key,
          userText: lastUserText,
          userExcerpt: firstUserLine(lastUserText),
          triggerKind: lastTriggerKind,
          nonSplittable: Boolean(NON_SPLITTABLE_TRIGGERS[lastTriggerKind]),
          fullText,
          answerHash: hash,
          title22: resolveDisplayTitle(ready ? cached.title22 : '', ready ? cached.summary200 : '', fullText),
          summary200: ready ? cached.summary200 : '',
          status: cached ? cached.status : 'idle',
          hasCache: ready,
          isLong: fullText.length > AUTO_COMPRESS_MIN_CHARS,
          singleAssistantBlock: true,
          time: Number(row.time) || lastUserTime || 0,
          changedCount: 0,
          added: 0,
          deleted: 0,
          changedFiles: [],
        })
        segStartSeq = 0
        continue
      }
    }
    // Extend previous segment's `endSeq` across trailing tool/process/reasoning rows before next trigger.
    if (!segStartSeq && out.length > 0 && row.kind !== 'pending') {
      const rSeq = maxRowSeq(row)
      if (rSeq > out[out.length - 1].endSeq) out[out.length - 1].endSeq = rSeq
    }
  }

  // Assign canonical strictly monotonic turn numbers (aligned to v2 seq-anchored phases when present;
  // prevents duplicate `#1` numbers when one Host turn contains mid-turn human injections / subagents).
  if (out.length > 0) {
    const validPhases = Array.isArray(phases)
      ? phases
          .filter(
            (p) => p && Number(p.startSeq) > 0 && Number(p.endSeq) >= Number(p.startSeq) && Number(p.startTurn) > 0,
          )
          .slice()
          .sort((a, b) => Number(a.startSeq) - Number(b.startSeq))
      : []
    let anchoredOffset = 0
    for (const p of validPhases) {
      let firstIdx = -1
      let lastIdx = -1
      for (let i = 0; i < out.length; i += 1) {
        const s = Number(out[i].seq) || 0
        if (s > 0 && s >= Number(p.startSeq) && s <= Number(p.endSeq)) {
          if (firstIdx < 0) firstIdx = i
          lastIdx = i
        }
      }
      if (firstIdx >= 0) {
        const expectedLen = Math.max(1, Number(p.endTurn) - Number(p.startTurn) + 1)
        const fullInWindow =
          firstIdx > 0 ||
          !hasEarlierHistory ||
          (out[0].startSeq > 0 && out[0].startSeq <= Number(p.startSeq)) ||
          lastIdx - firstIdx + 1 >= expectedLen
        anchoredOffset = fullInWindow ? Number(p.startTurn) - firstIdx : Number(p.endTurn) - lastIdx
        break
      }
    }
    if (anchoredOffset > 0) {
      for (let i = 0; i < out.length; i += 1) out[i].turn = Math.max(1, anchoredOffset + i)
    } else if (validPhases.length > 0 && out[0].startSeq > 0) {
      let maxBeforeEnd = 0
      for (const p of validPhases) {
        if (Number(p.endSeq) < out[0].startSeq) maxBeforeEnd = Math.max(maxBeforeEnd, Number(p.endTurn) || 0)
      }
      const base = Math.max(maxBeforeEnd + 1, hasEarlierHistory && out[0].hostTurn > 1 ? out[0].hostTurn : 1)
      for (let i = 0; i < out.length; i += 1) out[i].turn = base + i
    } else {
      const strictlyUniqueHost = out.every((x, i) => x.hostTurn > 0 && (i === 0 || x.hostTurn > out[i - 1].hostTurn))
      if (!strictlyUniqueHost) {
        const base = hasEarlierHistory && out[0].hostTurn > 1 ? out[0].hostTurn : 1
        for (let i = 0; i < out.length; i += 1) out[i].turn = base + i
      }
    }

    // Derive display-only turn labels (`#1..#26` for primary human turns opening a new Host turn;
    // neutral badges `插话` / `子智能体` / `后台任务` for mid-turn steers & waking subagent/job followups).
    // Never mutates internal `turn` / `startSeq` / `seq` / `endSeq` used by segmentation & editing.
    const seenPrimaryHost = new Set()
    const startsFromBeginning = !hasEarlierHistory && (!out[0].hostTurn || out[0].hostTurn === 1)
    let densePrimary = 0
    for (let i = 0; i < out.length; i += 1) {
      const item = out[i]
      const kind = String(item.triggerKind || 'human')
      if (item.nonSplittable) {
        item.displayTurn = 0
        item.displayBadgeKind = kind === 'tool-jobs' ? 'job' : 'subagent'
        item.displayBadgeLabel = kind === 'tool-jobs' ? '后台任务' : '子智能体'
        continue
      }
      if (kind !== 'human') {
        item.displayTurn = 0
        item.displayBadgeKind = 'trigger'
        item.displayBadgeLabel = '触发'
        continue
      }
      const ht = Number(item.hostTurn) || 0
      if (ht > 0 && seenPrimaryHost.has(ht)) {
        item.displayTurn = 0
        item.displayBadgeKind = 'steer'
        item.displayBadgeLabel = '插话'
        continue
      }
      if (ht > 0) seenPrimaryHost.add(ht)
      densePrimary += 1
      item.displayTurn = startsFromBeginning ? densePrimary : ht > 0 ? ht : densePrimary
      item.displayBadgeKind = 'turn'
      item.displayBadgeLabel = ''
    }
  }

  return out
}

/**
 * Resolve which turns should render as compact bubbles and which earlier
 * multi-segment assistant row keys should be hidden in compact mode.
 *
 * Rules:
 * - Latest completed turn (`latestTailKey`) defaults to FULL TEXT unless the
 *   user explicitly clicked compress (`forcedCompactSeqs.has(seq)`).
 * - Historical turns with `text.length > AUTO_COMPRESS_MIN_CHARS` collapse into
 *   a single compact bubble on the tail's anchor row when `compactMode` is on
 *   and the user did not expand them (`!expandedSeqs.has(seq)`), provided a
 *   `ready` summary exists.
 * - Turns `<= 400` chars render full text unless `forcedCompactSeqs.has(seq)`
 *   and a `ready` summary exists.
 */
export function resolveTurnCompactPlan({
  turnTails,
  tailMounts,
  compactMode = true,
  latestTailKey = '',
  expandedSeqs,
  forcedCompactSeqs,
  getSummary,
  hashCache = null,
}) {
  const compactByAnchorKey = new Map()
  const loadingByAnchorKey = new Map()
  const stateByTailKey = new Map()
  const hiddenMemberKeys = new Set()
  const pendingLazyItems = []

  const tails = turnTails && Array.isArray(turnTails.tails) ? turnTails.tails : []
  const mountByTailKey = new Map()
  if (tailMounts && typeof tailMounts.entries === 'function') {
    for (const [mountKey, tail] of tailMounts.entries()) {
      if (tail && tail.key) mountByTailKey.set(tail.key, mountKey)
    }
  }

  for (const tail of tails) {
    if (!tail || !tail.key) continue
    const fullText = normalizeTurnText(tail.text)
    const seq = Number(tail.seq) || 0
    if (!fullText || seq <= 0) continue

    const hash = turnAnswerHash(fullText, hashCache)
    const entry = typeof getSummary === 'function' ? getSummary(seq, hash) : null
    const hasCache = Boolean(entry && entry.status === 'ready' && entry.summary200)
    const status = entry ? entry.status : 'idle'
    const isLong = fullText.length > AUTO_COMPRESS_MIN_CHARS
    const isLatest = Boolean(latestTailKey && tail.key === latestTailKey)
    const forcedCompact = Boolean(forcedCompactSeqs && forcedCompactSeqs.has(seq))
    const manuallyExpanded = Boolean(expandedSeqs && expandedSeqs.has(seq))

    const wantsCompact = forcedCompact || (compactMode && !isLatest && isLong && !manuallyExpanded)
    const active = Boolean(wantsCompact && hasCache)
    // Always anchor compact bubbles on a visible assistant text row so turns ending
    // with an unfolded process/tool row never hide all assistant text.
    const anchorKey = tail.lastTextAnchorKey || mountByTailKey.get(tail.key) || tail.anchorKey || ''

    stateByTailKey.set(tail.key, {
      seq,
      turn: tail.turn,
      answerHash: hash,
      active,
      wantsCompact,
      hasCache,
      status,
      error: (entry && entry.error) || '',
      isLong,
      isLatest,
      anchorKey,
    })

    if (wantsCompact && !hasCache && status !== 'loading' && status !== 'error' && status !== 'skipped') {
      pendingLazyItems.push({
        seq,
        turn: tail.turn,
        text: fullText,
        answerHash: hash,
        anchorKey,
        singleAssistantBlock: tail.singleAssistantBlock === true,
      })
    }

    if (wantsCompact && !hasCache && status === 'loading' && anchorKey) {
      loadingByAnchorKey.set(anchorKey, { seq, turn: tail.turn })
    }

    if (active && anchorKey) {
      compactByAnchorKey.set(anchorKey, {
        seq,
        turn: tail.turn,
        title22: resolveDisplayTitle(entry.title22 || '', entry.summary200, fullText),
        summary200: entry.summary200,
        fullText,
        inheritedFrom: entry.inheritedFrom || null,
      })
      const members = Array.isArray(tail.memberKeys) ? tail.memberKeys : []
      for (const memberKey of members) {
        if (memberKey && memberKey !== anchorKey) hiddenMemberKeys.add(memberKey)
      }
    }
  }

  return {
    compactByAnchorKey,
    loadingByAnchorKey,
    stateByTailKey,
    hiddenMemberKeys,
    pendingLazyItems,
  }
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif)(?:[?#].*)?$/i
const URL_IMAGE_SRC_RE = /^(?:data:image\/|https?:\/\/|blob:|\/?api\/)/i
const UNSAFE_LOCAL_IMG_RE = /(?:^[/\\]{2}|[\x00-\x1f\x7f]|^file:)/i

function isSafeRelativeImagePath(rawPath) {
  const s = String(rawPath || '').trim()
  if (!s || UNSAFE_LOCAL_IMG_RE.test(s)) return false
  const slash = s.replace(/\\/g, '/')
  // Reject absolute Windows/POSIX paths and any `..` traversal segments.
  if (slash.startsWith('/') || /^[a-z]:/i.test(slash)) return false
  const parts = slash.split('/')
  if (parts.some((seg) => seg === '..')) return false
  return true
}

/**
 * Extract Markdown image references (`![alt](src)`) from original message text
 * while ignoring fenced code blocks. Rejects UNC, control chars, file://, and
 * parent-directory traversals. Pure function.
 */
export function extractMarkdownImages(text) {
  const raw = String(text == null ? '' : text)
  if (!raw || raw.indexOf('![') < 0) return []
  // Strip fenced code blocks so documentation examples never produce bogus thumbnails.
  const withoutFences = raw.replace(
    /(^|\n)[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*(?:```|~~~)[ \t]*(?=\n|$)|$)/g,
    '\n',
  )
  const out = []
  const seen = new Set()
  const re = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g
  let match = re.exec(withoutFences)
  while (match) {
    const alt = String(match[1] || '').trim()
    let src = String(match[2] || '').trim()
    if (src.startsWith('<') && src.endsWith('>')) src = src.slice(1, -1).trim()
    if (src && !/[\x00-\x1f\x7f]/.test(src)) {
      if (URL_IMAGE_SRC_RE.test(src)) {
        const key = 'url:' + src
        if (!seen.has(key)) {
          seen.add(key)
          out.push({ kind: 'url', src, alt })
        }
      } else if (IMAGE_EXT_RE.test(src)) {
        const cleanPath = src.replace(/[?#].*$/, '')
        if (isSafeRelativeImagePath(cleanPath)) {
          const key = 'local:' + cleanPath.replace(/\\/g, '/').toLowerCase()
          if (!seen.has(key)) {
            seen.add(key)
            out.push({ kind: 'local', path: cleanPath, alt })
          }
        }
      }
    }
    match = re.exec(withoutFences)
  }
  return out
}

/**
 * Collect ordered, deduplicated image descriptors from the original rows of a
 * compacted assistant turn or compacted user message (both durable image
 * attachments and inline Markdown images). Pure function.
 */
export function collectCompactMessageImages({ rows, text = '' } = {}) {
  const list = Array.isArray(rows) ? rows : []
  const out = []
  const seen = new Set()
  const pushAttachment = (attachment) => {
    if (!attachment || typeof attachment !== 'object') return
    const id = String(attachment.attachmentId || attachment.id || '')
    const key = id ? 'att:' + id : 'att-name:' + String(attachment.name || '') + ':' + out.length
    if (seen.has(key)) return
    seen.add(key)
    out.push({ kind: 'attachment', attachment })
  }
  const textParts = []
  for (const row of list) {
    if (!row || typeof row !== 'object') continue
    if (Array.isArray(row.attachments)) {
      for (const item of row.attachments) {
        if (item && item.type === 'image' && item.attachment) pushAttachment(item.attachment)
      }
    }
    if (Array.isArray(row.blocks)) {
      for (const block of row.blocks) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'image' && block.attachment) pushAttachment(block.attachment)
        else if (block.type === 'text' && typeof block.text === 'string' && block.text) textParts.push(block.text)
      }
    }
    if (typeof row.text === 'string' && row.text) textParts.push(row.text)
  }
  if (typeof text === 'string' && text) textParts.push(text)
  for (const img of extractMarkdownImages(textParts.join('\n\n'))) {
    const key = img.kind === 'url' ? 'url:' + img.src : 'local:' + img.path.replace(/\\/g, '/').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(img)
  }
  return out
}

/**
 * Truncate a long user message (`> maxChars`) into a clean preview string
 * (preserving grapheme/codepoint boundaries, never splitting surrogate pairs).
 */
export function truncateUserPreview(text, maxChars = USER_AUTO_FOLD_CHARS) {
  const raw = String(text == null ? '' : text)
  const chars = Array.from(raw)
  if (chars.length <= maxChars) {
    return { truncated: false, preview: raw, totalChars: chars.length }
  }
  return {
    truncated: true,
    preview: chars.slice(0, maxChars).join('').replace(/\s+$/u, '') + '…',
    totalChars: chars.length,
  }
}

/**
 * Compute the temporary auto-compress protection ceiling when jumping from
 * Search to a historical turn: protects all messages from the jump target up
 * through the earliest already-compacted turn in current history (or up to the
 * pre-jump position when no turn is compacted yet). Pure function.
 */
export function computeProtectedRange({ targetSeq, turns, preJumpMaxSeq = 0 }) {
  const target = Math.floor(Number(targetSeq) || 0)
  if (target <= 0) return { active: false, targetSeq: 0, maxProtectedSeq: 0 }
  const list = Array.isArray(turns) ? turns : []
  // Find the earliest already-compacted turn AT OR AFTER `target` so intermediate
  // turns between the jump target and pre-jump compacted history stay protected
  // even if an even older turn (< target) happened to be cached previously.
  let earliestCompactedSeq = 0
  for (const item of list) {
    if (!item || !item.hasCache) continue
    const seq = Math.floor(Number(item.seq) || 0)
    if (seq >= target && (earliestCompactedSeq === 0 || seq < earliestCompactedSeq)) {
      earliestCompactedSeq = seq
    }
  }
  const ceiling =
    earliestCompactedSeq > 0 ? earliestCompactedSeq : Math.max(target, Math.floor(Number(preJumpMaxSeq) || 0))
  return {
    active: true,
    targetSeq: target,
    earliestCompactedSeq,
    maxProtectedSeq: ceiling,
  }
}

/** True when `seq` falls inside the active temporary auto-compress protection window. */
export function isSeqProtected(seq, protectState) {
  if (!protectState || !protectState.active) return false
  const s = Math.floor(Number(seq) || 0)
  const maxSeq = Math.floor(Number(protectState.maxProtectedSeq) || 0)
  return s > 0 && maxSeq > 0 && s <= maxSeq
}

export function createTurnSummaryClient(deps = {}) {
  const rpc = deps.rpc
  const onChange = typeof deps.onChange === 'function' ? deps.onChange : () => {}

  // sessionId -> Map<`${seq}|${answerHash}`, Entry>
  const bySession = new Map()
  // `${sessionId}|${seq}|${answerHash}` -> Promise
  const inflight = new Map()
  // `${sessionId}|${seq}|${answerHash}` -> true (already queried via hydrate)
  const hydratedKeys = new Set()
  // `${sessionId}|${seq}|${answerHash}` -> true (initial SQLite hydrate settled)
  const settledHydratedKeys = new Set()
  // sessionId -> BatchState
  const batchBySession = new Map()
  // sessionId -> last candidates array passed to startBatch (for final hydrate on cancel)
  const batchCandidatesBySession = new Map()
  // sessionId -> { jobId, reportedDone }
  const batchReportBySession = new Map()
  // sessionId -> monotonic poll generation (prevents post-cancel/dispose poll revival)
  const pollGenBySession = new Map()
  // sessionId -> { compactModeOverride: null|boolean, expandedSeqs: Set<number>, forcedCompactSeqs: Set<number>, userExpandedSeqs: Set<number>, userFoldedSeqs: Set<number>, userForcedCompactSeqs: Set<number> }
  const viewStateBySession = new Map()
  // sessionId -> { query, aiOpen, aiPrompt, aiState }
  const searchStateBySession = new Map()
  // sessionId -> timerId
  const pollTimers = new Map()
  const listeners = new Set()
  const searchListeners = new Set()
  const compressListeners = new Set()

  function emptyViewState() {
    return {
      compactModeOverride: null,
      expandedSeqs: new Set(),
      forcedCompactSeqs: new Set(),
      userExpandedSeqs: new Set(),
      userFoldedSeqs: new Set(),
      userForcedCompactSeqs: new Set(),
    }
  }

  function emptySearchState() {
    return {
      query: '',
      aiOpen: false,
      aiPrompt: '',
      aiState: { loading: false, query: '', mode: '', matches: [], error: '', cached: false },
    }
  }

  function sessionMap(sessionId) {
    let map = bySession.get(sessionId)
    if (!map) {
      map = new Map()
      bySession.set(sessionId, map)
    }
    return map
  }

  function ensureViewState(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return emptyViewState()
    let state = viewStateBySession.get(sid)
    if (!state) {
      state = emptyViewState()
      viewStateBySession.set(sid, state)
    }
    return state
  }

  function getViewState(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return emptyViewState()
    return viewStateBySession.get(sid) || emptyViewState()
  }

  function getSearchState(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return emptySearchState()
    const saved = searchStateBySession.get(sid)
    if (!saved) return emptySearchState()
    return {
      query: String(saved.query || ''),
      aiOpen: Boolean(saved.aiOpen),
      aiPrompt: String(saved.aiPrompt || ''),
      aiState:
        saved.aiState && typeof saved.aiState === 'object'
          ? Object.assign(emptySearchState().aiState, saved.aiState, {
              matches: Array.isArray(saved.aiState.matches) ? saved.aiState.matches.slice() : [],
            })
          : emptySearchState().aiState,
    }
  }

  function subscribeSearch(listener) {
    if (typeof listener !== 'function') return () => {}
    searchListeners.add(listener)
    return () => searchListeners.delete(listener)
  }

  function notifySearch(sessionId) {
    for (const listener of Array.from(searchListeners)) {
      try {
        listener(sessionId)
      } catch {
        /* ignore subscriber error */
      }
    }
  }

  function setSearchState(sessionId, patch) {
    const sid = String(sessionId || '').trim()
    if (!sid || !patch || typeof patch !== 'object') return
    const prev = searchStateBySession.get(sid) || emptySearchState()
    const next = Object.assign({}, prev, patch)
    if (patch.aiState && typeof patch.aiState === 'object') {
      next.aiState = Object.assign({}, prev.aiState || emptySearchState().aiState, patch.aiState)
    }
    searchStateBySession.set(sid, next)
    notifySearch(sid)
  }

  function setCompactMode(sessionId, enabled) {
    const sid = String(sessionId || '').trim()
    if (!sid) return
    const state = ensureViewState(sid)
    state.compactModeOverride = enabled === null || enabled === undefined ? null : Boolean(enabled)
    state.expandedSeqs = new Set()
    state.forcedCompactSeqs = new Set()
    state.userForcedCompactSeqs = new Set()
    notify()
  }

  function setUserMessageExpanded(sessionId, seq) {
    const sid = String(sessionId || '').trim()
    const seqNum = Math.floor(Number(seq) || 0)
    if (!sid || seqNum <= 0) return
    const state = ensureViewState(sid)
    const nextExp = new Set(state.userExpandedSeqs)
    const nextFold = new Set(state.userFoldedSeqs)
    const nextForced = new Set(state.userForcedCompactSeqs)
    nextExp.add(seqNum)
    nextFold.delete(seqNum)
    nextForced.delete(seqNum)
    state.userExpandedSeqs = nextExp
    state.userFoldedSeqs = nextFold
    state.userForcedCompactSeqs = nextForced
    notify()
  }

  function setUserMessageFolded(sessionId, seq) {
    const sid = String(sessionId || '').trim()
    const seqNum = Math.floor(Number(seq) || 0)
    if (!sid || seqNum <= 0) return
    const state = ensureViewState(sid)
    const nextExp = new Set(state.userExpandedSeqs)
    const nextFold = new Set(state.userFoldedSeqs)
    const nextForced = new Set(state.userForcedCompactSeqs)
    nextFold.add(seqNum)
    nextExp.delete(seqNum)
    nextForced.delete(seqNum)
    state.userExpandedSeqs = nextExp
    state.userFoldedSeqs = nextFold
    state.userForcedCompactSeqs = nextForced
    notify()
  }

  function setUserMessageForcedCompact(sessionId, seq) {
    const sid = String(sessionId || '').trim()
    const seqNum = Math.floor(Number(seq) || 0)
    if (!sid || seqNum <= 0) return
    const state = ensureViewState(sid)
    const nextExp = new Set(state.userExpandedSeqs)
    const nextFold = new Set(state.userFoldedSeqs)
    const nextForced = new Set(state.userForcedCompactSeqs)
    nextForced.add(seqNum)
    nextExp.delete(seqNum)
    nextFold.delete(seqNum)
    state.userExpandedSeqs = nextExp
    state.userFoldedSeqs = nextFold
    state.userForcedCompactSeqs = nextForced
    notify()
  }

  function setTurnExpanded(sessionId, seq) {
    const sid = String(sessionId || '').trim()
    const seqNum = Math.floor(Number(seq) || 0)
    if (!sid || seqNum <= 0) return
    const state = ensureViewState(sid)
    const nextExpanded = new Set(state.expandedSeqs)
    const nextForced = new Set(state.forcedCompactSeqs)
    nextExpanded.add(seqNum)
    nextForced.delete(seqNum)
    state.expandedSeqs = nextExpanded
    state.forcedCompactSeqs = nextForced
    notify()
  }

  function setTurnForcedCompact(sessionId, seq) {
    const sid = String(sessionId || '').trim()
    const seqNum = Math.floor(Number(seq) || 0)
    if (!sid || seqNum <= 0) return
    const state = ensureViewState(sid)
    const nextExpanded = new Set(state.expandedSeqs)
    const nextForced = new Set(state.forcedCompactSeqs)
    nextForced.add(seqNum)
    nextExpanded.delete(seqNum)
    state.expandedSeqs = nextExpanded
    state.forcedCompactSeqs = nextForced
    notify()
  }

  function clearTurnOverride(sessionId, seq) {
    const sid = String(sessionId || '').trim()
    const seqNum = Math.floor(Number(seq) || 0)
    if (!sid || seqNum <= 0) return
    const state = viewStateBySession.get(sid)
    if (!state) return
    if (!state.expandedSeqs.has(seqNum) && !state.forcedCompactSeqs.has(seqNum)) return
    const nextExpanded = new Set(state.expandedSeqs)
    const nextForced = new Set(state.forcedCompactSeqs)
    nextExpanded.delete(seqNum)
    nextForced.delete(seqNum)
    state.expandedSeqs = nextExpanded
    state.forcedCompactSeqs = nextForced
    notify()
  }

  function subscribeCompressEvents(listener) {
    if (typeof listener !== 'function') return () => {}
    compressListeners.add(listener)
    return () => compressListeners.delete(listener)
  }

  function emitCompressEvent(payload) {
    if (!payload) return
    if (payload.kind !== 'error' && !(Number(payload.count) > 0)) return
    for (const listener of Array.from(compressListeners)) {
      try {
        listener(payload)
      } catch {
        /* ignore subscriber error */
      }
    }
  }

  function entryKey(seq, answerHash) {
    return `${Math.floor(Number(seq) || 0)}|${String(answerHash || '')}`
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function notify() {
    try {
      onChange()
    } catch {
      /* listener errors never break client store */
    }
    for (const listener of Array.from(listeners)) {
      try {
        listener()
      } catch {
        /* ignore subscriber error */
      }
    }
  }

  function getEntry(sessionId, seq, answerHash) {
    const sid = String(sessionId || '').trim()
    if (!sid || !seq || !answerHash) return null
    const map = bySession.get(sid)
    return map ? map.get(entryKey(seq, answerHash)) || null : null
  }

  function setEntry(sessionId, seq, answerHash, entry) {
    const sid = String(sessionId || '').trim()
    if (!sid || !seq || !answerHash) return
    sessionMap(sid).set(entryKey(seq, answerHash), entry)
    notify()
  }

  function isSettledHydrated(sessionId, seq, answerHash) {
    const sid = String(sessionId || '').trim()
    if (!sid || !seq || !answerHash) return false
    return settledHydratedKeys.has(`${sid}|${entryKey(seq, answerHash)}`)
  }

  async function hydrate(sessionId, candidates) {
    const sid = String(sessionId || '').trim()
    const list = Array.isArray(candidates) ? candidates : []
    if (!sid || list.length === 0 || typeof rpc !== 'function') return

    const toQuery = []
    for (const item of list) {
      if (!item || !item.seq || !item.answerHash) continue
      const fullKey = `${sid}|${entryKey(item.seq, item.answerHash)}`
      if (hydratedKeys.has(fullKey)) continue
      hydratedKeys.add(fullKey)
      toQuery.push({ seq: Math.floor(Number(item.seq)), answerHash: String(item.answerHash) })
    }
    if (toQuery.length === 0) return

    try {
      const res = await rpc('aiTurnSummaryGet', { sessionId: sid, items: toQuery })
      const summaries = res && res.summaries && typeof res.summaries === 'object' ? res.summaries : null
      const catalogReady = !res || res.catalogReady !== false
      const map = sessionMap(sid)
      for (const item of toQuery) {
        const fullKey = `${sid}|${entryKey(item.seq, item.answerHash)}`
        const hit = summaries ? summaries[String(item.seq)] : null
        if (!hit || !hit.summary200) {
          if (catalogReady) {
            settledHydratedKeys.add(fullKey)
          } else {
            // Host model catalog wasn't mounted yet on early startup: allow re-hydration once ready.
            hydratedKeys.delete(fullKey)
          }
          continue
        }
        settledHydratedKeys.add(fullKey)
        map.set(entryKey(item.seq, item.answerHash), {
          status: 'ready',
          seq: item.seq,
          answerHash: item.answerHash,
          title22: String(hit.title22 || ''),
          summary200: String(hit.summary200 || ''),
          inheritedFrom: hit.inheritedFrom || null,
          error: '',
        })
      }
      // Always notify once a hydrate batch settles so viewport lazy compression
      // gated on `isSettledHydrated` can proceed for genuine cache misses.
      notify()
    } catch {
      // Allow retry later if transient RPC error occurred, and mark settled so
      // interactive fallback is not permanently blocked.
      for (const item of toQuery) {
        const fullKey = `${sid}|${entryKey(item.seq, item.answerHash)}`
        hydratedKeys.delete(fullKey)
        settledHydratedKeys.add(fullKey)
      }
      notify()
    }
  }

  async function requestOne({
    sessionId,
    seq,
    turn,
    text,
    force = false,
    workspaceId = '',
    singleAssistantBlock = false,
    role = 'assistant',
  }) {
    const sid = String(sessionId || '').trim()
    const seqNum = Math.floor(Number(seq) || 0)
    const normalized = normalizeTurnText(text)
    if (!sid || seqNum <= 0 || !normalized || typeof rpc !== 'function') return null

    const hash = turnAnswerHash(normalized)
    const existing = getEntry(sid, seqNum, hash)
    if (existing && existing.status === 'ready') return existing

    const dedupKey = `${sid}|${entryKey(seqNum, hash)}`
    if (inflight.has(dedupKey)) return inflight.get(dedupKey)

    setEntry(sid, seqNum, hash, {
      status: 'loading',
      seq: seqNum,
      answerHash: hash,
      title22: existing ? existing.title22 : '',
      summary200: existing ? existing.summary200 : '',
      error: '',
    })

    const promise = (async () => {
      try {
        const res = await rpc('aiTurnSummaryRequest', {
          sessionId: sid,
          seq: seqNum,
          turn: Number(turn) || 0,
          text: normalized,
          force: Boolean(force),
          workspaceId: String(workspaceId || ''),
          singleAssistantBlock: Boolean(singleAssistantBlock),
          role: role === 'user' ? 'user' : 'assistant',
        })
        if (res && res.ok && res.status === 'ready' && res.summary) {
          const readyEntry = {
            status: 'ready',
            seq: seqNum,
            answerHash: hash,
            title22: String(res.summary.title22 || ''),
            summary200: String(res.summary.summary200 || ''),
            inheritedFrom: res.summary.inheritedFrom || null,
            error: '',
          }
          setEntry(sid, seqNum, hash, readyEntry)
          if (res.cached !== true) {
            emitCompressEvent({ sessionId: sid, count: 1, source: force ? 'manual' : 'auto' })
          }
          return readyEntry
        }
        if (res && res.ok && res.status === 'skipped') {
          const skipEntry = {
            status: 'skipped',
            seq: seqNum,
            answerHash: hash,
            title22: '',
            summary200: '',
            error: '',
          }
          setEntry(sid, seqNum, hash, skipEntry)
          return skipEntry
        }
        const diagMsg =
          res && res.diagnostic && typeof res.diagnostic.message === 'string' && res.diagnostic.message
            ? res.diagnostic.message
            : String((res && (res.code || res.error)) || '压缩失败')
        const errEntry = {
          status: 'error',
          seq: seqNum,
          answerHash: hash,
          title22: '',
          summary200: '',
          error: diagMsg,
          code: String((res && res.code) || 'llm-error'),
          diagnostic: (res && res.diagnostic) || null,
          retried: Boolean(res && res.retried),
        }
        setEntry(sid, seqNum, hash, errEntry)
        emitCompressEvent({
          sessionId: sid,
          kind: 'error',
          source: force ? 'manual' : 'auto',
          message: diagMsg,
          code: errEntry.code,
          retried: errEntry.retried,
        })
        return errEntry
      } catch (error) {
        const msg = String((error && error.message) || error || '压缩失败')
        const errEntry = {
          status: 'error',
          seq: seqNum,
          answerHash: hash,
          title22: '',
          summary200: '',
          error: msg,
          code: 'rpc-error',
          diagnostic: null,
          retried: false,
        }
        setEntry(sid, seqNum, hash, errEntry)
        emitCompressEvent({
          sessionId: sid,
          kind: 'error',
          source: force ? 'manual' : 'auto',
          message: msg,
          code: 'rpc-error',
          retried: false,
        })
        return errEntry
      } finally {
        inflight.delete(dedupKey)
      }
    })()

    inflight.set(dedupKey, promise)
    return promise
  }

  function bumpPollGen(sessionId) {
    const next = (pollGenBySession.get(sessionId) || 0) + 1
    pollGenBySession.set(sessionId, next)
    return next
  }

  function stopPolling(sessionId) {
    bumpPollGen(sessionId)
    const timer = pollTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      pollTimers.delete(sessionId)
    }
  }

  function reportBatchCompletion(sessionId, status) {
    if (!status || status.running) return
    const rawCount =
      typeof status.newlyCompressed === 'number' && Number.isFinite(status.newlyCompressed)
        ? status.newlyCompressed
        : Number(status.done) || 0
    const count = Math.max(0, Math.floor(rawCount))
    const failedCount = Math.max(0, Math.floor(Number(status.failed) || 0))
    const jobId = String(status.jobId || '')
    const prev = batchReportBySession.get(sessionId)
    const prevDone = prev && prev.jobId === jobId ? prev.reportedDone : 0
    const prevFailed = prev && prev.jobId === jobId ? prev.reportedFailed || 0 : 0
    if (count > prevDone) {
      batchReportBySession.set(sessionId, { jobId, reportedDone: count, reportedFailed: prevFailed })
      emitCompressEvent({ sessionId, count: count - prevDone, source: 'batch' })
    }
    if (failedCount > prevFailed) {
      batchReportBySession.set(sessionId, {
        jobId,
        reportedDone: Math.max(count, prevDone),
        reportedFailed: failedCount,
      })
      const diagMsg =
        status.lastDiagnostic && typeof status.lastDiagnostic.message === 'string' && status.lastDiagnostic.message
          ? status.lastDiagnostic.message
          : '部分消息压缩失败'
      emitCompressEvent({
        sessionId,
        kind: 'error',
        source: 'batch',
        message: `${failedCount} 条失败（${diagMsg}）`,
        code: (status.lastDiagnostic && status.lastDiagnostic.code) || 'batch-error',
        retried: true,
      })
    }
  }

  function scheduleBatchPoll(sessionId, candidates, expectedGen) {
    const existingTimer = pollTimers.get(sessionId)
    if (existingTimer) {
      clearTimeout(existingTimer)
      pollTimers.delete(sessionId)
    }
    const gen = expectedGen !== undefined ? expectedGen : pollGenBySession.get(sessionId) || 0
    const timer = setTimeout(async () => {
      pollTimers.delete(sessionId)
      if ((pollGenBySession.get(sessionId) || 0) !== gen) return
      try {
        const status = await rpc('aiTurnSummaryBatch', { sessionId, statusOnly: true })
        if ((pollGenBySession.get(sessionId) || 0) !== gen) return
        if (status && typeof status === 'object') {
          batchBySession.set(sessionId, status)
          // Refresh newly completed summaries from SQLite.
          for (const item of candidates) {
            hydratedKeys.delete(`${sessionId}|${entryKey(item.seq, item.answerHash)}`)
          }
          await hydrate(sessionId, candidates)
          if ((pollGenBySession.get(sessionId) || 0) !== gen) return
          notify()
          if (status.running) {
            scheduleBatchPoll(sessionId, candidates, gen)
          } else {
            reportBatchCompletion(sessionId, status)
          }
        }
      } catch {
        /* stop polling on error */
      }
    }, BATCH_POLL_MS)
    pollTimers.set(sessionId, timer)
  }

  async function startBatch(sessionId, items) {
    const sid = String(sessionId || '').trim()
    const list = Array.isArray(items) ? items : []
    if (!sid || typeof rpc !== 'function') return null
    const candidates = list
      .filter((item) => item && item.seq > 0 && item.text)
      .map((item) => ({
        seq: Math.floor(Number(item.seq)),
        turn: Number(item.turn) || 0,
        text: normalizeTurnText(item.text),
        answerHash: item.answerHash || turnAnswerHash(item.text),
        workspaceId: item.workspaceId || '',
        singleAssistantBlock: item.singleAssistantBlock === true,
        role: item.role === 'user' ? 'user' : 'assistant',
      }))
    batchCandidatesBySession.set(sid, candidates)
    const gen = bumpPollGen(sid)
    const status = await rpc('aiTurnSummaryBatch', {
      sessionId: sid,
      items: candidates.map(({ seq, turn, text, workspaceId, singleAssistantBlock, role }) => ({
        seq,
        turn,
        text,
        workspaceId,
        singleAssistantBlock,
        role,
      })),
    })
    if ((pollGenBySession.get(sid) || 0) !== gen) return status
    if (status && typeof status === 'object') {
      batchBySession.set(sid, status)
      if (status.jobId) {
        const prev = batchReportBySession.get(sid)
        if (!prev || prev.jobId !== status.jobId) {
          batchReportBySession.set(sid, { jobId: String(status.jobId), reportedDone: 0 })
        }
      }
      notify()
      if (status.running) {
        scheduleBatchPoll(sid, candidates, gen)
      } else {
        reportBatchCompletion(sid, status)
      }
    }
    return status
  }

  async function cancelBatch(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid || typeof rpc !== 'function') return null
    stopPolling(sid)
    const res = await rpc('aiTurnSummaryCancel', { sessionId: sid })
    const prev = batchBySession.get(sid)
    const finalStatus =
      res && res.status && typeof res.status === 'object'
        ? Object.assign({}, res.status, { running: false })
        : prev
          ? Object.assign({}, prev, { running: false, status: 'cancelled' })
          : null
    const candidates = batchCandidatesBySession.get(sid) || []
    if (candidates.length > 0) {
      for (const item of candidates) {
        hydratedKeys.delete(`${sid}|${entryKey(item.seq, item.answerHash)}`)
      }
      await hydrate(sid, candidates)
    }
    if (finalStatus) {
      batchBySession.set(sid, finalStatus)
      notify()
      reportBatchCompletion(sid, finalStatus)
    }
    return res
  }

  function getBatch(sessionId) {
    return batchBySession.get(String(sessionId || '').trim()) || null
  }

  function clearSession(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return
    stopPolling(sid)
    bySession.delete(sid)
    batchBySession.delete(sid)
    batchCandidatesBySession.delete(sid)
    batchReportBySession.delete(sid)
    viewStateBySession.delete(sid)
    searchStateBySession.delete(sid)
    for (const key of Array.from(hydratedKeys)) {
      if (key.startsWith(sid + '|')) hydratedKeys.delete(key)
    }
    for (const key of Array.from(settledHydratedKeys)) {
      if (key.startsWith(sid + '|')) settledHydratedKeys.delete(key)
    }
    notify()
  }

  function dispose() {
    for (const sid of Array.from(pollTimers.keys())) stopPolling(sid)
    for (const sid of Array.from(pollGenBySession.keys())) bumpPollGen(sid)
    listeners.clear()
    searchListeners.clear()
    compressListeners.clear()
    bySession.clear()
    inflight.clear()
    hydratedKeys.clear()
    settledHydratedKeys.clear()
    batchBySession.clear()
    batchCandidatesBySession.clear()
    batchReportBySession.clear()
    viewStateBySession.clear()
    searchStateBySession.clear()
  }

  return {
    subscribe,
    subscribeSearch,
    subscribeCompressEvents,
    hydrate,
    isSettledHydrated,
    requestOne,
    startBatch,
    cancelBatch,
    getEntry,
    getBatch,
    getViewState,
    getSearchState,
    setSearchState,
    setCompactMode,
    setTurnExpanded,
    setTurnForcedCompact,
    clearTurnOverride,
    setUserMessageExpanded,
    setUserMessageFolded,
    setUserMessageForcedCompact,
    clearSession,
    dispose,
  }
}

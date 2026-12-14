// Conversation row components: user/assistant/tool/process/reasoning/notice/turn-tail.
//
// Reuses live `@deepseek-ai/dsh-client-ui-primitives` when mounted inside DSH
// (`DisclosureRow`, `TextShimmer`, `StateDot`, `DiffBlock`, `TerminalBlock`,
// product icons) and degrades cleanly to sprite/DOM fallbacks in tests.
//
// Built by a factory so modules receive h/React and render helpers; zero module state.
import { rowUsage, rowText, toolArguments } from './rows.js'
import {
  buildToolDetailsModel,
  contextInjectionModel,
  formatCacheHitPercent,
  formatExactTokens,
  formatTriggerClock,
  parseTerminalExitStatus,
  reasoningPreview,
  toolRowModel,
  turnTriggerDetails,
} from './native-rows.js'
import { pendingLabel } from './pending.js'
import { sameConversationRowProps, sameTurnTailRowProps } from './row-memo.js'
import {
  formatRunDuration,
  planTitleChange,
  processActivity,
  processLiveTitle,
  processTitle,
  runningTailLabel,
} from './process-summary.js'
import { infoCircleSvg } from '../ui/chrome-icons.js'
import { createDshPrimitives } from './dsh-primitives.js'
import { createDisclosure } from './disclosure.js'
import {
  GROUP_BODY_SCROLL_KEYS,
  createProcessFollowState,
  groupBodyAttributes,
  stepProcessScroll,
} from './group-body.js'
import { rowTime } from '../core/format.js'
import { createMarkdownProvider } from '../markdown/provider.js'
import {
  PHASE_TYPES,
  countPhasePrimaryTurns,
  createPhaseEditDraft,
  mergeDraftAt,
  releaseDraftLastClosed,
  splitDraftAfter,
  splitDraftOpenTail,
} from './phase-editor.js'
import { AUTO_COMPRESS_MIN_CHARS } from './turn-summary-client.js'

function phaseTypeMeta(type) {
  return PHASE_TYPES[type] || PHASE_TYPES.implement
}

function normalizePhaseFileEntry(entry) {
  if (!entry) return null
  if (typeof entry === 'string') {
    const p = entry.trim()
    return p ? { path: p, display: p, added: 0, deleted: 0 } : null
  }
  if (typeof entry === 'object') {
    const p = String(entry.path || entry.display || '').trim()
    if (!p) return null
    return {
      path: p,
      display: String(entry.display || p),
      added: Number(entry.added) || 0,
      deleted: Number(entry.deleted) || 0,
    }
  }
  return null
}

function aggregatePhaseChangedFiles(phase, phaseRows, changedMetaByTurn) {
  const byPath = new Map()
  const mergeFile = (item) => {
    const norm = normalizePhaseFileEntry(item)
    if (!norm) return
    const key = norm.path.replace(/\\/g, '/').toLowerCase()
    const prev = byPath.get(key)
    if (!prev) {
      byPath.set(key, norm)
    } else {
      prev.added += norm.added
      prev.deleted += norm.deleted
    }
  }
  if (phase && Array.isArray(phase.changedFiles)) {
    for (const f of phase.changedFiles) mergeFile(f)
  }
  if (changedMetaByTurn && typeof changedMetaByTurn.get === 'function' && phase) {
    const startT = Number(phase.startTurn) || 0
    const endT = Number(phase.endTurn) || 0
    for (let t = startT; t <= endT; t += 1) {
      const meta = changedMetaByTurn.get(t)
      const list =
        meta && Array.isArray(meta.fileDetails) && meta.fileDetails.length > 0 ? meta.fileDetails : meta && meta.files
      if (!Array.isArray(list)) continue
      for (const f of list) mergeFile(f)
    }
  }
  if (Array.isArray(phaseRows)) {
    for (const r of phaseRows) {
      if (!r || !Array.isArray(r.changedFiles)) continue
      for (const f of r.changedFiles) mergeFile(f)
    }
  }
  return Array.from(byPath.values())
}

function aggregatePhaseCommits(phase, phaseRows, changedMetaByTurn) {
  const bySha = new Map()
  const addCommit = (c) => {
    if (!c || typeof c !== 'object') return
    const sha = String(c.sha || c.shortSha || '').trim()
    if (!sha || bySha.has(sha)) return
    bySha.set(sha, {
      sha,
      shortSha: String(c.shortSha || sha.slice(0, 7)),
      subject: String(c.subject || ''),
    })
  }
  if (phase && Array.isArray(phase.commits)) {
    for (const c of phase.commits) addCommit(c)
  }
  if (changedMetaByTurn && typeof changedMetaByTurn.get === 'function' && phase) {
    for (let t = Number(phase.startTurn) || 0; t <= (Number(phase.endTurn) || 0); t += 1) {
      const meta = changedMetaByTurn.get(t)
      if (meta && Array.isArray(meta.commits)) {
        for (const c of meta.commits) addCommit(c)
      }
    }
  }
  if (Array.isArray(phaseRows)) {
    for (const r of phaseRows) {
      if (!r || !Array.isArray(r.commits)) continue
      for (const c of r.commits) addCommit(c)
    }
  }
  return Array.from(bySha.values())
}

/**
 * Pure row decorator for Wave 1.5 Apple color-framed waterfall chapters.
 *
 * When `phaseChaptersEnabled !== true`, returns the original `rows` reference
 * unchanged (zero overhead, exact legacy flat waterfall).
 * When enabled:
 *   - Closed expanded chapters wrap member rows with `phase-header` +
 *     `phaseFrame` body metadata + `phase-footer` + `phase-seam`.
 *   - Collapsed chapters replace all member rows with a single `phase-collapsed`
 *     row (<=200-char recap + aggregated changed files & commits) + `phase-seam`.
 *   - Open tail ("进行中") rows remain completely unframed with no bottom seam.
 *   - Optional `inlineConfirm` is inserted immediately after `inlineConfirm.afterTurn`.
 */
export function decorateRowsWithPhaseChapters(options = {}) {
  const rows = Array.isArray(options.rows) ? options.rows : []
  if (options.phaseChaptersEnabled !== true) return rows
  const rawPhases = Array.isArray(options.phases)
    ? options.phases.filter(
        (ph) => ph && ph.loaded !== false && Number(ph.startTurn) > 0 && Number(ph.endTurn) >= Number(ph.startTurn),
      )
    : []
  const useSeqRange =
    rawPhases.length > 0 &&
    rawPhases.every((ph) => Number(ph.startSeq) > 0 && Number(ph.endSeq) >= Number(ph.startSeq)) &&
    rows.some((r) => r && (Number(r.seq) > 0 || Number(r.forkSeq) > 0))
  const phases = rawPhases
    .slice()
    .sort((a, b) =>
      useSeqRange
        ? Number(a.startSeq) - Number(b.startSeq) || Number(a.startTurn) - Number(b.startTurn)
        : Number(a.startTurn) - Number(b.startTurn),
    )
  const inlineConfirm =
    options.inlineConfirm && Number(options.inlineConfirm.afterTurn) > 0 ? options.inlineConfirm : null
  if (phases.length === 0 && !inlineConfirm) return rows

  const collapsedSet = options.collapsedPhaseIds instanceof Set ? options.collapsedPhaseIds : new Set()
  const changedMetaByTurn = options.changedMetaByTurn || null
  const turnList = Array.isArray(options.turns) ? options.turns : []

  // Attribute real DSH rows that omit `.turn` (`user`, `turn-trigger`, `notice`)
  // to their chronological turn (and canonical turn via seq when available).
  const effectiveTurns = new Array(rows.length).fill(0)
  const effectiveSeqs = new Array(rows.length).fill(0)
  const rowOwnSeq = (r) => {
    if (!r || r.kind === 'pending') return 0
    const s = Number(r.seq) || (r.kind === 'turn-tail' ? Number(r.forkSeq) : 0) || 0
    if (s > 0) return s
    if (Array.isArray(r.rows)) {
      for (const c of r.rows) {
        const cs = Number(c && c.seq) || 0
        if (cs > 0) return cs
      }
    }
    return 0
  }
  let prevTurn = 0
  let prevSeq = 0
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (!r || r.kind === 'pending') {
      prevTurn = 0
      prevSeq = 0
      continue
    }
    const ownT = Number(r.turn) || 0
    if (ownT > 0) {
      effectiveTurns[i] = ownT
      prevTurn = ownT
    } else if (r.kind === 'user' || r.kind === 'turn-trigger') {
      let nextT = 0
      for (let j = i + 1; j < rows.length; j += 1) {
        const nr = rows[j]
        if (!nr || nr.kind === 'pending') break
        const nt = Number(nr.turn) || 0
        if (nt > 0) {
          nextT = nt
          break
        }
      }
      effectiveTurns[i] = nextT
      prevTurn = nextT
    } else {
      effectiveTurns[i] = prevTurn
    }

    const ownS = rowOwnSeq(r)
    if (ownS > 0) {
      effectiveSeqs[i] = ownS
      prevSeq = ownS
    } else if (r.kind === 'user' || r.kind === 'turn-trigger' || r.kind === 'turn-process') {
      let nextS = 0
      for (let j = i + 1; j < rows.length; j += 1) {
        const nr = rows[j]
        if (!nr || nr.kind === 'pending') break
        const ns = rowOwnSeq(nr)
        if (ns > 0) {
          nextS = ns
          break
        }
      }
      effectiveSeqs[i] = nextS || prevSeq
      if (nextS > 0) prevSeq = nextS
    } else {
      effectiveSeqs[i] = prevSeq
    }
  }

  // Resolve canonical turn per row when `turns` carry `[startSeq, endSeq]` (keeps inlineConfirm accurate on split Host turns).
  const canonicalTurns = new Array(rows.length).fill(0)
  if (turnList.length > 0 && rows.some((r) => rowOwnSeq(r) > 0)) {
    for (let i = 0; i < rows.length; i += 1) {
      const s = effectiveSeqs[i]
      if (s > 0) {
        for (let ti = 0; ti < turnList.length; ti += 1) {
          const t = turnList[ti]
          const ts = Number(t && (t.startSeq || t.seq)) || 0
          const te = Number(t && (t.endSeq || t.seq)) || 0
          if (ts > 0 && te >= ts && s >= ts && s <= te) {
            canonicalTurns[i] = Number(t.turn) || 0
            break
          }
        }
      }
      if (!canonicalTurns[i]) canonicalTurns[i] = effectiveTurns[i]
    }
  } else {
    for (let i = 0; i < rows.length; i += 1) canonicalTurns[i] = effectiveTurns[i]
  }

  // Group rows by phaseId for loaded closed phases (seq-interval first, turn-number fallback for seq-less fixtures).
  const rowsByPhaseId = new Map()
  const phaseByTurn = new Map()
  for (const ph of phases) {
    rowsByPhaseId.set(ph.phaseId, [])
    if (!useSeqRange) {
      for (let t = Number(ph.startTurn); t <= Number(ph.endTurn); t += 1) {
        phaseByTurn.set(t, ph)
      }
    }
  }
  const phaseForRow = new Array(rows.length).fill(null)
  if (useSeqRange) {
    let trailingOwner = null
    let trailingOwnerIdx = -1
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]
      if (!r || r.kind === 'pending') {
        trailingOwner = null
        trailingOwnerIdx = -1
        continue
      }
      const s = effectiveSeqs[i]
      let matched = null
      let matchedIdx = -1
      if (s > 0) {
        for (let pIdx = 0; pIdx < phases.length; pIdx += 1) {
          const ph = phases[pIdx]
          if (s >= Number(ph.startSeq) && s <= Number(ph.endSeq)) {
            matched = ph
            matchedIdx = pIdx
            break
          }
        }
      }
      if (matched) {
        phaseForRow[i] = matched
        trailingOwner = matched
        trailingOwnerIdx = matchedIdx
        rowsByPhaseId.get(matched.phaseId).push({ row: r, turn: canonicalTurns[i] })
      } else if (r.kind === 'user' || r.kind === 'turn-trigger') {
        trailingOwner = null
        trailingOwnerIdx = -1
      } else if (
        trailingOwner &&
        (r.kind === 'notice' || r.kind === 'turn-tail' || r.kind === 'change') &&
        (trailingOwnerIdx + 1 >= phases.length || s === 0 || s < Number(phases[trailingOwnerIdx + 1].startSeq))
      ) {
        // Keep trailing end-of-turn notice/tail inside the chapter it immediately closes.
        phaseForRow[i] = trailingOwner
        rowsByPhaseId.get(trailingOwner.phaseId).push({ row: r, turn: canonicalTurns[i] })
      }
    }
  } else {
    for (let i = 0; i < rows.length; i += 1) {
      const turn = effectiveTurns[i]
      const ph = turn > 0 ? phaseByTurn.get(turn) : null
      if (ph) {
        phaseForRow[i] = ph
        rowsByPhaseId.get(ph.phaseId).push({ row: rows[i], turn })
      }
    }
  }

  // Precompute deterministic session-wide chapter ordinal & consecutive same-type parity
  // across ALL ordered phases so loading earlier history never flips visual parity.
  const altByPhaseId = new Map()
  const ordByPhaseId = new Map()
  let prevPhaseType = ''
  let sameTypeRun = 0
  for (let i = 0; i < phases.length; i += 1) {
    const ph = phases[i]
    const pt = (ph && ph.phaseType) || 'implement'
    sameTypeRun = pt === prevPhaseType ? sameTypeRun + 1 : 0
    prevPhaseType = pt
    altByPhaseId.set(ph.phaseId, sameTypeRun % 2 === 1)
    ordByPhaseId.set(ph.phaseId, Number(ph.ordinal) > 0 ? Math.floor(Number(ph.ordinal)) : i + 1)
  }

  // Only render closed phases that actually have rows in the loaded transcript.
  const activePhases = phases.filter((ph) => (rowsByPhaseId.get(ph.phaseId) || []).length > 0)
  if (activePhases.length === 0 && !inlineConfirm) return rows
  const activePhaseIndex = new Map()
  activePhases.forEach((ph, idx) => activePhaseIndex.set(ph.phaseId, idx))

  // Precompute the last row index for each turn so inlineConfirm renders after the turn's last row.
  const lastRowIndexByTurn = new Map()
  for (let i = 0; i < rows.length; i += 1) {
    const t = canonicalTurns[i]
    if (t > 0) lastRowIndexByTurn.set(t, i)
  }

  const out = []
  const emittedPhases = new Set()
  let confirmEmitted = false
  const confirmTurn = inlineConfirm ? Number(inlineConfirm.afterTurn) : 0

  const maybeEmitConfirmRow = () => {
    if (!inlineConfirm || confirmEmitted) return
    confirmEmitted = true
    out.push({
      kind: 'phase-confirm',
      key: `phase-confirm:${confirmTurn}`,
      turn: confirmTurn,
      confirm: inlineConfirm,
    })
  }

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    const turn = canonicalTurns[i]
    const ph = phaseForRow[i]
    if (ph && activePhaseIndex.has(ph.phaseId)) {
      if (emittedPhases.has(ph.phaseId)) continue
      emittedPhases.add(ph.phaseId)
      const pIdx = activePhaseIndex.get(ph.phaseId)
      const nextPh = activePhases[pIdx + 1] || null
      const isLastClosed = pIdx === activePhases.length - 1
      const isAlt = altByPhaseId.get(ph.phaseId) === true
      const ordinal = ordByPhaseId.get(ph.phaseId) || pIdx + 1
      const nextOrdinal = nextPh ? ordByPhaseId.get(nextPh.phaseId) || pIdx + 2 : 0
      const turnCount =
        turnList.length > 0
          ? countPhasePrimaryTurns(ph, turnList)
          : Math.max(1, Number(ph.endTurn) - Number(ph.startTurn) + 1)
      const phaseEntries = rowsByPhaseId.get(ph.phaseId) || []
      const phaseRows = phaseEntries.map((e) => e.row)
      const turnNumbers = []
      for (let t = Number(ph.startTurn); t <= Number(ph.endTurn); t += 1) turnNumbers.push(t)

      if (collapsedSet.has(ph.phaseId)) {
        out.push({
          kind: 'phase-collapsed',
          key: `phase-collapsed:${ph.phaseId}`,
          phase: ph,
          ordinal,
          isAlt,
          turn: Number(ph.startTurn),
          endTurn: Number(ph.endTurn),
          turnNumbers,
          turnCount,
          seq: Number(ph.startSeq) || 0,
          endSeq: Number(ph.endSeq) || 0,
          recap200: String(ph.recap200 || ph.oneLine36 || ''),
          changedFiles: aggregatePhaseChangedFiles(ph, phaseRows, changedMetaByTurn),
          commits: aggregatePhaseCommits(ph, phaseRows, changedMetaByTurn),
        })
      } else {
        out.push({
          kind: 'phase-header',
          key: `phase-header:${ph.phaseId}`,
          phase: ph,
          ordinal,
          isAlt,
          turnCount,
          turn: Number(ph.startTurn),
          seq: Number(ph.startSeq) || 0,
        })
        const lastIdxWithinPhaseByTurn = new Map()
        for (let k = 0; k < phaseEntries.length; k += 1) {
          const rt = phaseEntries[k].turn
          if (rt > 0) lastIdxWithinPhaseByTurn.set(rt, k)
        }
        const frameMeta = {
          phaseId: ph.phaseId,
          phaseType: ph.phaseType || 'implement',
          isBody: true,
          isAlt,
          ordinal,
        }
        for (let k = 0; k < phaseEntries.length; k += 1) {
          const member = phaseEntries[k].row
          const mt = phaseEntries[k].turn
          out.push(Object.assign({}, member, { phaseFrame: frameMeta }))
          if (
            inlineConfirm &&
            !confirmEmitted &&
            confirmTurn === mt &&
            confirmTurn < Number(ph.endTurn) &&
            lastIdxWithinPhaseByTurn.get(mt) === k
          ) {
            maybeEmitConfirmRow()
          }
        }
        out.push({
          kind: 'phase-footer',
          key: `phase-footer:${ph.phaseId}`,
          phase: ph,
          ordinal,
          isAlt,
          turnCount,
          turn: Number(ph.endTurn),
          seq: Number(ph.endSeq) || 0,
        })
      }
      out.push({
        kind: 'phase-seam',
        key: `phase-seam:${ph.phaseId}:${ph.endTurn}`,
        phaseId: ph.phaseId,
        phase: ph,
        ordinal,
        nextOrdinal,
        phaseType: ph.phaseType || 'implement',
        nextPhaseType: nextPh ? nextPh.phaseType || 'implement' : '',
        cutAfterTurn: Number(ph.endTurn),
        cutAfterSeq: Number(ph.endSeq) || 0,
        boundaryLocked: Boolean(ph.boundaryLocked),
        isLastClosed,
        phaseTitle: ph.title18 || '',
      })
      if (inlineConfirm && !confirmEmitted && confirmTurn === Number(ph.endTurn)) {
        maybeEmitConfirmRow()
      }
      continue
    }

    // Open tail / unframed row
    out.push(row)
    if (inlineConfirm && !confirmEmitted && confirmTurn === turn && lastRowIndexByTurn.get(turn) === i) {
      maybeEmitConfirmRow()
    }
  }

  if (inlineConfirm && !confirmEmitted) {
    maybeEmitConfirmRow()
  }

  return out
}

/**
 * Pure planner for waterfall quick-cut / unsplit actions (Spec §7.3):
 *   - Cut inside a closed chapter -> 2 affected closed phases (inline confirm with 2 inputs).
 *   - Cut mid-ongoing -> closes ONLY upper half (1 affected closed phase, 1 input); tail stays ongoing.
 *   - Cut at latest turn -> closes tail (1 affected closed phase, 1 input).
 *   - Uncut last closed boundary -> immediate release back to ongoing (0 Token, no confirm, no rejections).
 *   - Uncut boundary between two closed phases -> merges into 1 closed phase (1 input).
 */
export function planWaterfallPhaseAction({ phases = [], turns = [], action = 'cut', turn = 0 } = {}) {
  const targetTurn = Number(turn) || 0
  if (targetTurn <= 0) return { kind: 'noop', reason: 'invalid-turn' }
  const turnList = Array.isArray(turns) ? turns : []
  const startSeqByTurn = new Map()
  const endSeqByTurn = new Map()
  let minTurn = Infinity
  let maxTurn = 0
  for (const t of turnList) {
    const tn = Number(t && t.turn) || 0
    const sStart = Number(t && (t.startSeq || t.seq)) || 0
    const sEnd = Number(t && (t.endSeq || t.seq)) || 0
    if (tn > 0) {
      if (tn < minTurn) minTurn = tn
      if (tn > maxTurn) maxTurn = tn
      if (sStart > 0) startSeqByTurn.set(tn, sStart)
      if (sEnd > 0) endSeqByTurn.set(tn, sEnd)
    }
  }
  const loadedFromTurn = Number.isFinite(minTurn) && minTurn > 0 ? minTurn : 1
  const totalTurns = Math.max(maxTurn, targetTurn)
  const applyRealSeqs = (draftObj) => {
    if (!draftObj || !Array.isArray(draftObj.phases)) return draftObj
    return Object.assign({}, draftObj, {
      phases: draftObj.phases.map((p) => {
        const realStart = startSeqByTurn.get(Number(p.startTurn))
        const realEnd = endSeqByTurn.get(Number(p.endTurn))
        return Object.assign({}, p, {
          startSeq: realStart || p.startSeq,
          endSeq: realEnd || p.endSeq,
        })
      }),
    })
  }

  const draft = createPhaseEditDraft(phases)
  const closed = draft.phases || []

  if (action === 'uncut') {
    const idx = closed.findIndex((p) => Number(p.endTurn) === targetTurn)
    if (idx < 0) return { kind: 'noop', reason: 'boundary-not-found' }
    if (idx === closed.length - 1) {
      const nextDraft = releaseDraftLastClosed(draft)
      if (!nextDraft) return { kind: 'noop', reason: 'cannot-release' }
      return {
        kind: 'release-immediate',
        afterTurn: targetTurn,
        draft: applyRealSeqs(nextDraft),
        affectedPhases: [],
      }
    }
    const nextDraft = mergeDraftAt(draft, idx)
    if (!nextDraft) return { kind: 'noop', reason: 'cannot-merge' }
    const hydrated = applyRealSeqs(nextDraft)
    return {
      kind: 'confirm',
      mode: 'merge-closed',
      afterTurn: targetTurn,
      draft: hydrated,
      affectedPhases: hydrated.phases.filter((p) => p.affected),
    }
  }

  // action === 'cut'
  const insideIdx = closed.findIndex((p) => targetTurn >= Number(p.startTurn) && targetTurn < Number(p.endTurn))
  if (insideIdx >= 0) {
    const nextDraft = splitDraftAfter(draft, targetTurn)
    if (!nextDraft) return { kind: 'noop', reason: 'cannot-split' }
    const hydrated = applyRealSeqs(nextDraft)
    return {
      kind: 'confirm',
      mode: 'split-closed',
      afterTurn: targetTurn,
      draft: hydrated,
      affectedPhases: hydrated.phases.filter((p) => p.affected),
    }
  }

  const alreadyBoundary = closed.some((p) => Number(p.endTurn) === targetTurn)
  if (alreadyBoundary) return { kind: 'noop', reason: 'already-cut' }

  const nextDraft = splitDraftOpenTail(draft, targetTurn, loadedFromTurn, totalTurns)
  if (!nextDraft) return { kind: 'noop', reason: 'cannot-split-tail' }
  const hydrated = applyRealSeqs(nextDraft)
  return {
    kind: 'confirm',
    mode: targetTurn === totalTurns ? 'close-tail' : 'split-ongoing',
    afterTurn: targetTurn,
    draft: hydrated,
    affectedPhases: hydrated.phases.filter((p) => p.affected),
  }
}

function formatToolInput(raw) {
  if (!raw) return ''
  const text = String(raw)
  try {
    const parsed = JSON.parse(text)
    return JSON.stringify(parsed, null, 2)
  } catch {
    return text
  }
}

function buildDiffHunks(row) {
  if (!row || (row.name !== 'edit' && row.name !== 'write')) return null
  const args = toolArguments(row)
  const path = typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : ''
  if (row.name === 'edit') {
    const oldText =
      typeof args.old_string === 'string' ? args.old_string : typeof args.oldText === 'string' ? args.oldText : null
    const newText =
      typeof args.new_string === 'string' ? args.new_string : typeof args.newText === 'string' ? args.newText : null
    if (oldText === null || newText === null) return null
    return [{ path: path || 'file', oldText, newText }]
  }
  const content = typeof args.content === 'string' ? args.content : typeof args.text === 'string' ? args.text : null
  if (content === null) return null
  return [{ path: path || 'file', oldText: null, newText: content }]
}

function buildTerminalProps(row, model, sessionCwd) {
  if (!row || model.variant !== 'bash') return null
  if (model.state === 'error' || model.state === 'stopped') return null
  const args = toolArguments(row)
  const command = typeof args.command === 'string' ? args.command : typeof args.script === 'string' ? args.script : ''
  if (!command) return null
  const meta = row.meta && typeof row.meta === 'object' ? row.meta : null
  const cwd =
    (meta && typeof meta.cwd === 'string' && meta.cwd) ||
    (typeof args.workdir === 'string' && args.workdir) ||
    (typeof args.cwd === 'string' && args.cwd) ||
    (typeof sessionCwd === 'string' && sessionCwd) ||
    undefined
  const running = model.state === 'running' || model.state === 'preparing'
  if (running) {
    return {
      command,
      cwd,
      output: undefined,
      exitCode: undefined,
      signal: undefined,
      running: true,
    }
  }
  const parsed = parseTerminalExitStatus(typeof row.result === 'string' ? row.result : '')
  const explicitExit = model.exitCode !== null && model.exitCode !== undefined
  return {
    command,
    cwd,
    output: parsed.output.length > 0 ? parsed.output : undefined,
    exitCode: explicitExit ? model.exitCode : parsed.exitCode,
    signal: explicitExit ? undefined : parsed.signal,
    running: false,
  }
}

function safeHttpUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return undefined
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : undefined
  } catch {
    return undefined
  }
}

function webFetchHref(row) {
  if (!row || row.name !== 'web_fetch') return undefined
  const args = toolArguments(row)
  return safeHttpUrl(args.url)
}

function buildWebProps(row, model) {
  if (!row || model.state !== 'ok') return null
  if (row.name !== 'web_fetch' && row.name !== 'web_search') return null
  const meta = row.meta && typeof row.meta === 'object' ? row.meta : null
  const args = toolArguments(row)
  if (row.name === 'web_fetch') {
    if (meta && typeof meta.url === 'string' && Number.isInteger(meta.statusCode)) {
      return {
        kind: 'fetch',
        url: safeHttpUrl(meta.url) || '',
        statusCode: meta.statusCode,
        truncated: Boolean(meta.truncated),
      }
    }
    const rawUrl = typeof args.url === 'string' ? args.url.trim() : ''
    const url = safeHttpUrl(rawUrl) || ''
    if (!rawUrl) return null
    const text = String(row.result || '')
    const statusMatch = /\b(?:HTTP(?:\/[\d.]+)?|status(?:\s*code)?)\s*[:=]?\s*(\d{3})\b/i.exec(text)
    const statusCode = statusMatch ? Number(statusMatch[1]) : 200
    const truncated = /truncat|截断/i.test(text)
    return { kind: 'fetch', url, statusCode, truncated }
  }
  if (meta && Array.isArray(meta.sources)) {
    const sources = meta.sources
      .filter((s) => s && typeof s === 'object' && typeof s.url === 'string')
      .map((s) => ({
        url: safeHttpUrl(s.url) || '',
        title: typeof s.title === 'string' ? s.title : undefined,
        snippet: typeof s.snippet === 'string' ? s.snippet : undefined,
        publishedAt: typeof s.publishedAt === 'string' ? s.publishedAt : undefined,
      }))
    return {
      kind: 'search',
      answer: typeof meta.answer === 'string' ? meta.answer : undefined,
      sources,
      truncated: Boolean(meta.truncated),
    }
  }
  const text = String(row.result || '').trim()
  if (!text) return { kind: 'search', answer: undefined, sources: [], truncated: false }
  const sources = []
  const seen = new Set()
  const mdLinks = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g
  let m = mdLinks.exec(text)
  while (m !== null) {
    if (!seen.has(m[2])) {
      seen.add(m[2])
      sources.push({ title: m[1].trim(), url: m[2] })
    }
    m = mdLinks.exec(text)
  }
  return {
    kind: 'search',
    answer: sources.length > 0 ? undefined : text,
    sources,
    truncated: /truncat|截断/i.test(text),
  }
}

function relativizeLabel(filePath, sessionCwd) {
  const value = String(filePath || '')
  const root = String(sessionCwd || '').replace(/[\\/]+$/, '')
  if (!value || !root) return value
  const normVal = value.replace(/\\/g, '/')
  const normRoot = root.replace(/\\/g, '/')
  if (normVal.toLowerCase().startsWith(normRoot.toLowerCase() + '/')) {
    return normVal.slice(normRoot.length + 1)
  }
  return value
}

function buildReadProps(row, model, sessionCwd) {
  if (!row || row.name !== 'read' || model.state !== 'ok') return null
  const meta = row.meta && typeof row.meta === 'object' ? row.meta : null
  if (meta && typeof meta.path === 'string' && Array.isArray(meta.lines) && Number.isInteger(meta.totalLines)) {
    return {
      label: relativizeLabel(meta.path, sessionCwd),
      lines: meta.lines,
      totalLines: meta.totalLines,
      lang: typeof meta.lang === 'string' ? meta.lang : undefined,
    }
  }
  const text = typeof row.result === 'string' ? row.result : ''
  const envelope = /^<path>([^\n]*)<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>$/u.exec(text)
  if (!envelope) return null
  const rawLines = envelope[2].split('\n')
  const args = toolArguments(row)
  const startOffset = Number.isInteger(Number(args.offset)) && Number(args.offset) >= 1 ? Number(args.offset) : 1
  const lines = []
  let totalLines = 0
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]
    if (/^\(End of file - total (\d+) lines\)/.test(line)) {
      const totalMatch = /total (\d+) lines/.exec(line)
      if (totalMatch) totalLines = Number(totalMatch[1])
      continue
    }
    const numbered = /^\s*(\d+)(?:\|\s?|\t)(.*)$/.exec(line)
    if (numbered) {
      lines.push({ number: Number(numbered[1]), text: numbered[2] })
    } else {
      lines.push({ number: startOffset + lines.length, text: line })
    }
  }
  if (lines.length === 0) return null
  const lastNum = lines[lines.length - 1].number
  return {
    label: relativizeLabel(envelope[1], sessionCwd),
    lines,
    totalLines: Math.max(totalLines, lastNum, lines.length),
    lang: undefined,
  }
}

function buildSearchProps(row, model) {
  if (!row || (row.name !== 'grep' && row.name !== 'glob') || model.state !== 'ok') return null
  const meta = row.meta && typeof row.meta === 'object' ? row.meta : null
  if (meta && typeof meta.truncated === 'boolean' && Number.isInteger(meta.total)) {
    if (row.name === 'grep' && meta.shape === 'matches' && Array.isArray(meta.files)) {
      return { kind: 'matches', files: meta.files, total: meta.total, truncated: meta.truncated }
    }
    if (row.name === 'glob' && meta.shape === 'paths' && Array.isArray(meta.paths)) {
      return { kind: 'paths', paths: meta.paths, total: meta.total, truncated: meta.truncated }
    }
  }
  const text = typeof row.result === 'string' ? row.result.trim() : ''
  if (!text) return null
  if (row.name === 'glob') {
    const paths = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    if (paths.length === 0) return null
    return { kind: 'paths', paths, total: paths.length, truncated: false }
  }
  const byFile = new Map()
  let total = 0
  for (const rawLine of text.split(/\r?\n/)) {
    const m = /^([^:\n]+):(\d+):(.*)$/.exec(rawLine)
    if (!m) continue
    const filePath = m[1]
    const lineNumber = Number(m[2])
    if (!Number.isInteger(lineNumber) || lineNumber < 1) continue
    let group = byFile.get(filePath)
    if (!group) {
      group = { path: filePath, matches: [] }
      byFile.set(filePath, group)
    }
    group.matches.push({ lineNumber, line: m[3] })
    total += 1
  }
  if (total === 0) return null
  return { kind: 'matches', files: Array.from(byFile.values()), total, truncated: false }
}

function basenameOf(filePath) {
  const value = String(filePath || '').replace(/[\\/]+$/, '')
  const slash = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
  return slash >= 0 ? value.slice(slash + 1) : value
}

function fileExtOf(name, nativeFn) {
  if (typeof nativeFn === 'function') return String(nativeFn(name) || '')
  const base = basenameOf(name)
  const dot = base.lastIndexOf('.')
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1) : ''
}

function cardDescription(description, fallback) {
  const trimmed =
    typeof description === 'string' ? description.replace(/\s*(?:\([^()]*\)|（[^（）]*）)\s*$/u, '').trim() : ''
  return trimmed || fallback
}

function resolveDisplayPath(cwd, filePath) {
  const value = String(filePath || '')
  if (!value || !cwd || /^(?:[a-z]:[\\/]|[\\/])/i.test(value)) return value
  const sep = cwd.indexOf('\\') >= 0 ? '\\' : '/'
  return cwd.replace(/[\\/]+$/, '') + sep + value.replace(/^[\\/]+/, '')
}

/**
 * Strictly resolve a workspace-relative image path inside `cwd`. Rejects UNC
 * paths (`//`, `\\`), `file:`, control chars, absolute paths outside `cwd`, and
 * `..` traversals escaping `cwd`. Returns `''` when unsafe.
 */
function resolveContainedImagePath(cwd, filePath) {
  const raw = String(filePath || '').trim()
  const base = String(cwd || '').trim()
  if (!raw || !base) return ''
  if (/[\x00-\x1f\x7f]/.test(raw) || /^[/\\]{2}/.test(raw) || /^file:/i.test(raw)) return ''
  const slashRaw = raw.replace(/\\/g, '/')
  if (slashRaw.startsWith('/') || /^[a-z]:/i.test(slashRaw)) return ''
  const normalized = []
  for (const seg of slashRaw.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') return ''
    normalized.push(seg)
  }
  if (normalized.length === 0) return ''
  const sep = base.indexOf('\\') >= 0 && base.indexOf('/') < 0 ? '\\' : '/'
  return base.replace(/[\\/]+$/, '') + sep + normalized.join(sep)
}

/**
 * Compute viewport-clamped `position: fixed` coordinates for a floating popover/menu
 * anchored to `anchorRect`. Prefers placing above the anchor and flips below when top
 * room is tight, clamping horizontally within viewport bounds so narrow split AI units
 * and phase color bars never clip the popover.
 */
export function computeFloatingAnchorPlacement(input) {
  const opts = input && typeof input === 'object' ? input : {}
  const anchor = opts.anchorRect && typeof opts.anchorRect === 'object' ? opts.anchorRect : null
  const vw = Math.max(160, Number(opts.viewportWidth) || 1280)
  const vh = Math.max(120, Number(opts.viewportHeight) || 720)
  const margin = Number.isFinite(Number(opts.margin)) ? Math.max(0, Number(opts.margin)) : 10
  const gap = Number.isFinite(Number(opts.gap)) ? Math.max(0, Number(opts.gap)) : 6
  const availW = Math.max(120, vw - margin * 2)
  const availH = Math.max(80, vh - margin * 2)
  const width = Math.min(Math.max(Number(opts.width) || 260, 120), availW)
  const height = Math.min(Math.max(Number(opts.height) || 160, 48), availH)
  const align = opts.align === 'right' ? 'right' : 'left'
  const prefer = opts.prefer === 'below' ? 'below' : 'above'

  const rawLeft = anchor ? (align === 'right' ? (Number(anchor.right) || 0) - width : Number(anchor.left) || 0) : margin
  const maxLeft = Math.max(margin, vw - margin - width)
  const left = Math.round(Math.max(margin, Math.min(maxLeft, rawLeft)))

  const anchorTop = anchor && Number.isFinite(Number(anchor.top)) ? Number(anchor.top) : margin + height
  const anchorBottom = anchor && Number.isFinite(Number(anchor.bottom)) ? Number(anchor.bottom) : anchorTop
  const aboveSpace = Math.max(0, anchorTop - gap - margin)
  const belowSpace = Math.max(0, vh - margin - (anchorBottom + gap))
  const maxTop = Math.max(margin, vh - margin - height)

  let placement = prefer
  let top
  if (prefer === 'above') {
    if (height <= aboveSpace) {
      placement = 'above'
      top = anchorTop - gap - height
    } else if (height <= belowSpace) {
      placement = 'below'
      top = anchorBottom + gap
    } else if (belowSpace > aboveSpace) {
      placement = 'below'
      top = Math.min(maxTop, anchorBottom + gap)
    } else {
      placement = 'above'
      top = Math.max(margin, anchorTop - gap - height)
    }
  } else if (height <= belowSpace) {
    placement = 'below'
    top = anchorBottom + gap
  } else if (height <= aboveSpace) {
    placement = 'above'
    top = anchorTop - gap - height
  } else if (aboveSpace > belowSpace) {
    placement = 'above'
    top = Math.max(margin, anchorTop - gap - height)
  } else {
    placement = 'below'
    top = Math.min(maxTop, anchorBottom + gap)
  }

  return {
    left,
    top: Math.round(Math.max(margin, Math.min(maxTop, top))),
    placement,
    maxHeight: Math.max(80, Math.floor(availH)),
  }
}

export function createRowsView(deps) {
  const h = deps.h
  const React = deps.React
  const createPortal = typeof deps.createPortal === 'function' ? deps.createPortal : null
  const rpc = deps.rpc
  const markdownProvider = deps.markdownProvider || createMarkdownProvider({ h })
  const renderMarkdown = markdownProvider.renderMarkdown
  const copyText = deps.copyText
  const contextMenu = deps.contextMenu || null
  const compactDiag = deps.compactDiag || null
  const primitives = deps.primitives || createDshPrimitives({ h, React, uiPrimitives: deps.uiPrimitives })
  const Disclosure = createDisclosure({ h, React, primitives, uiPrimitives: deps.uiPrimitives })

  function clearWindowSelection() {
    if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return
    try {
      const sel = window.getSelection()
      if (sel && typeof sel.removeAllRanges === 'function') sel.removeAllRanges()
    } catch {
      /* ignore selection clear failure */
    }
  }

  function hasNonEmptySelection() {
    if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false
    try {
      const sel = window.getSelection()
      return Boolean(sel && String(sel.toString() || '').trim())
    } catch {
      return false
    }
  }

  function handleExpandBubbleDoubleClick(event, expandFn, enabled) {
    if (enabled === false || typeof expandFn !== 'function') return
    const target = event && event.target
    const targetDesc = target ? `${target.tagName || ''}.${String(target.className || '').slice(0, 60)}` : ''
    if (compactDiag) {
      compactDiag.mark('dblclick-expand-enter', { target: targetDesc, enabled })
    }
    if (target && typeof target.closest === 'function') {
      try {
        if (target.closest('button, a, img, input, textarea, [data-no-dblclick-expand]')) {
          if (compactDiag) compactDiag.mark('dblclick-expand-blocked', { target: targetDesc })
          return
        }
      } catch {
        /* ignore selector error */
      }
    }
    if (compactDiag) compactDiag.mark('dblclick-expand-fire', { target: targetDesc })
    expandFn()
    clearWindowSelection()
  }

  function handleCollapseDoubleClick(event, collapseFn, enabled) {
    if (enabled === false || typeof collapseFn !== 'function') return
    const target = event && event.target
    const targetDesc = target ? `${target.tagName || ''}.${String(target.className || '').slice(0, 60)}` : ''
    const clientY = event && typeof event.clientY === 'number' ? Math.round(event.clientY) : null
    if (compactDiag) {
      compactDiag.mark('dblclick-collapse-enter', { target: targetDesc, clientY, enabled })
    }
    if (target && typeof target.closest === 'function') {
      try {
        if (
          target.closest(
            'button, a, img, input, textarea, pre, code, table, .fm-ai-reasoning, .fm-ai-meta, .fm-ai-img-wrap, .fm-ai-file, [data-no-dblclick-collapse], [data-no-dblclick-expand]',
          )
        ) {
          if (compactDiag) compactDiag.mark('dblclick-collapse-blocked', { target: targetDesc })
          return
        }
      } catch {
        /* ignore selector error */
      }
    }
    if (compactDiag) compactDiag.mark('dblclick-collapse-fire', { target: targetDesc, clientY })
    collapseFn(event && typeof event.clientY === 'number' ? event.clientY : null)
    clearWindowSelection()
  }

  function handleExpandBubbleKeyDown(event, expandFn) {
    if (typeof expandFn !== 'function' || !event) return
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      if (typeof event.preventDefault === 'function') event.preventDefault()
      expandFn()
    }
  }

  function handleCompactBubbleContextMenu(event, payload) {
    if (!contextMenu || typeof contextMenu.openAt !== 'function') return
    if (event && typeof event.preventDefault === 'function') event.preventDefault()
    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
    contextMenu.openAt(event, {
      target: Object.assign({ kind: 'ai-compact-message' }, payload),
    })
  }

  function handleExpandedMessageContextMenu(event, payload) {
    if (!contextMenu || typeof contextMenu.openAt !== 'function') return
    if (hasNonEmptySelection()) return
    const target = event && event.target
    if (target && typeof target.closest === 'function') {
      try {
        if (target.closest('button, a, img, input, textarea, .fm-ai-reasoning, .fm-ai-meta')) return
      } catch {
        /* ignore selector error */
      }
    }
    const clientY = event && typeof event.clientY === 'number' ? event.clientY : null
    handleCompactBubbleContextMenu(event, Object.assign({ clientY }, payload))
  }

  // Image attachments are stored as base64 data URLs: keep bounded.
  const ATTACHMENT_CACHE_LIMIT = 48
  const attachmentCache = new Map()

  function rememberAttachment(key, source) {
    if (!key || !source) return
    attachmentCache.delete(key)
    attachmentCache.set(key, source)
    while (attachmentCache.size > ATTACHMENT_CACHE_LIMIT) {
      const oldest = attachmentCache.keys().next().value
      if (oldest === undefined) break
      attachmentCache.delete(oldest)
    }
  }

  /** Native `singleFit` from ui-attachment/src/MessageImage.tsx (240px long edge, [0.25, 4] aspect clamp). */
  function singleImageFit(attachment) {
    const w = Number(attachment && attachment.width)
    const hVal = Number(attachment && attachment.height)
    if (!Number.isFinite(w) || !Number.isFinite(hVal) || w <= 0 || hVal <= 0) {
      return { width: 240, height: 180, objectPosition: 'center' }
    }
    const natural = w / hVal
    const ratio = Math.min(4, Math.max(0.25, natural))
    const box = ratio >= 1 ? { width: 240, height: 240 / ratio } : { width: 240 * ratio, height: 240 }
    const scale = Math.min(1, w / box.width, hVal / box.height)
    return {
      width: Math.max(44, Math.round(box.width * scale)),
      height: Math.max(44, Math.round(box.height * scale)),
      objectPosition: natural < 0.25 ? 'center top' : natural > 4 ? 'left center' : 'center',
    }
  }

  function renderLightbox(src, alt, onClose) {
    const stopBubble = (event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
    }
    const dialog = primitives.ImageLightbox
      ? h(primitives.ImageLightbox, {
          src,
          alt,
          labels: primitives.IMAGE_LIGHTBOX_LABELS,
          onClose,
        })
      : h(
          'div',
          {
            className: 'fm-ai-lightbox-backdrop',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': '查看原图',
            tabIndex: -1,
            onKeyDown: (event) => {
              stopBubble(event)
              if (event && event.key === 'Escape') {
                if (typeof event.preventDefault === 'function') event.preventDefault()
                onClose()
              }
            },
            onPointerDown: stopBubble,
            onMouseDown: (event) => {
              stopBubble(event)
              if (event && event.target === event.currentTarget) onClose()
            },
            onClick: stopBubble,
          },
          h('img', {
            className: 'fm-ai-lightbox-img',
            src,
            alt,
            onPointerDown: stopBubble,
            onMouseDown: stopBubble,
            onClick: stopBubble,
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-ai-lightbox-close',
              'aria-label': '关闭预览',
              onPointerDown: stopBubble,
              onMouseDown: stopBubble,
              onClick: (event) => {
                stopBubble(event)
                onClose()
              },
            },
            '×',
          ),
        )
    // Portal events in React still bubble along the React fiber tree; stop them
    // here so interacting with the lightbox never leaks into `.fm-canvas` marquee.
    return h(
      'span',
      {
        style: { display: 'contents' },
        onPointerDown: stopBubble,
        onMouseDown: stopBubble,
        onClick: stopBubble,
        onDoubleClick: stopBubble,
        onContextMenu: stopBubble,
      },
      dialog,
    )
  }

  /** Native-aligned durable image tile/single preview with retry and ImageLightbox. */
  function ImageAttachment(props) {
    const attachment = props.attachment || {}
    const variant = props.variant === 'tile' ? 'tile' : 'single'
    const cacheKey = String(props.sessionId || '') + ':' + String(attachment.attachmentId || '')
    const [source, setSource] = React.useState(attachmentCache.get(cacheKey) || null)
    const [failed, setFailed] = React.useState(false)
    const [attempt, setAttempt] = React.useState(0)
    const [open, setOpen] = React.useState(false)

    React.useEffect(() => {
      if (attachmentCache.has(cacheKey)) {
        setSource(attachmentCache.get(cacheKey))
        setFailed(false)
        return undefined
      }
      if (!props.sessionId || !attachment.attachmentId) {
        setFailed(true)
        return undefined
      }
      let alive = true
      setFailed(false)
      rpc('sessionAttachment', { sessionId: props.sessionId, attachment })
        .then((value) => {
          if (!alive) return
          if (!value || !value.data) {
            setFailed(true)
            return
          }
          const media = (value.attachment && value.attachment.mediaType) || attachment.mediaType || 'image/png'
          const src = 'data:' + media + ';base64,' + value.data
          rememberAttachment(cacheKey, src)
          setSource(src)
          setFailed(false)
        })
        .catch(() => {
          if (alive) setFailed(true)
        })
      return () => {
        alive = false
      }
    }, [cacheKey, attempt])

    const label = attachment.name || '附件图片'
    const fit = variant === 'single' ? singleImageFit(attachment) : null

    if (failed) {
      return h(
        'button',
        {
          type: 'button',
          className: 'fm-ai-img-error',
          'data-variant': variant,
          title: '图片加载失败，点击重试',
          onClick: () => setAttempt((prev) => prev + 1),
        },
        variant === 'tile' ? primitives.renderIcon('refresh-outline', 14) : '图片加载失败，点击重试',
      )
    }
    return h(
      React.Fragment || 'span',
      null,
      h(
        'button',
        {
          type: 'button',
          className: 'fm-ai-img-frame',
          'data-variant': variant,
          style: fit ? { width: fit.width + 'px', height: fit.height + 'px' } : undefined,
          title: source ? '查看原图：' + label : '图片加载中…',
          'aria-label': source ? '查看原图 ' + label : '图片加载中',
          onClick: () => {
            if (source) setOpen(true)
          },
        },
        source
          ? h('img', {
              className: 'fm-ai-img',
              'data-fm-context-image': '1',
              'data-fm-image-kind': 'attachment',
              'data-fm-image-name': label,
              src: source,
              alt: label,
              style: fit ? { objectPosition: fit.objectPosition } : undefined,
            })
          : h('span', { className: 'fm-ai-img-pending' }, variant === 'tile' ? '…' : '图片加载中…'),
      ),
      open && source ? renderLightbox(source, label, () => setOpen(false)) : null,
    )
  }

  /** Native `ImageGallery` layout: 1 image -> singleFit box, 2+ images -> 64px tiles. */
  function MessageImageGallery(props) {
    const images = Array.isArray(props.images) ? props.images : []
    if (images.length === 0) return null
    const variant = props.compact === true || images.length > 1 ? 'tile' : 'single'
    return h(
      'div',
      { className: 'fm-ai-img-gallery', 'data-align': props.align === 'end' ? 'end' : 'start' },
      images.map((attachment, idx) =>
        h(ImageAttachment, {
          key: ((attachment && attachment.attachmentId) || 'img') + ':' + idx,
          sessionId: props.sessionId,
          attachment,
          variant,
        }),
      ),
    )
  }

  /** Direct URL / data-URL thumbnail tile for compacted messages, opening full lightbox on click. */
  function CompactDirectImageTile(props) {
    const src = String(props.src || '')
    const label = String(props.alt || '图片')
    const [open, setOpen] = React.useState(false)
    if (!src) return null
    return h(
      React.Fragment || 'span',
      null,
      h(
        'button',
        {
          type: 'button',
          className: 'fm-ai-img-frame fm-ai-compact-img-tile',
          'data-variant': 'tile',
          title: '查看原图：' + label,
          'aria-label': '查看原图 ' + label,
          onClick: () => setOpen(true),
        },
        h('img', {
          className: 'fm-ai-img',
          src,
          alt: label,
          referrerPolicy: 'no-referrer',
        }),
      ),
      open ? renderLightbox(src, label, () => setOpen(false)) : null,
    )
  }

  /** Local workspace image thumbnail tile fetched via `thumb` RPC, opening full lightbox on click. */
  function CompactLocalImageTile(props) {
    const fullPath = String(props.path || '')
    const label = String(props.alt || basenameOf(fullPath) || '图片')
    const cacheKey = 'local:' + fullPath
    const [source, setSource] = React.useState(attachmentCache.get(cacheKey) || null)
    const [failed, setFailed] = React.useState(false)
    const [open, setOpen] = React.useState(false)

    React.useEffect(() => {
      if (!fullPath || typeof rpc !== 'function') {
        setSource(null)
        setFailed(true)
        return undefined
      }
      if (attachmentCache.has(cacheKey)) {
        setSource(attachmentCache.get(cacheKey))
        setFailed(false)
        return undefined
      }
      let alive = true
      setSource(null)
      setFailed(false)
      rpc('thumb', { path: fullPath })
        .then((res) => {
          if (!alive) return
          if (!res || !res.bytes) {
            setFailed(true)
            return
          }
          const src = 'data:' + (res.mime || 'image/png') + ';base64,' + res.bytes
          rememberAttachment(cacheKey, src)
          setSource(src)
          setFailed(false)
        })
        .catch(() => {
          if (alive) setFailed(true)
        })
      return () => {
        alive = false
      }
    }, [cacheKey])

    if (!fullPath || failed) return null
    return h(
      React.Fragment || 'span',
      null,
      h(
        'button',
        {
          type: 'button',
          className: 'fm-ai-img-frame fm-ai-compact-img-tile',
          'data-variant': 'tile',
          title: source ? '查看原图：' + label : '图片加载中…',
          'aria-label': source ? '查看原图 ' + label : '图片加载中',
          onClick: () => {
            if (source) setOpen(true)
          },
        },
        source
          ? h('img', { className: 'fm-ai-img', src: source, alt: label })
          : h('span', { className: 'fm-ai-img-pending' }, '…'),
      ),
      open && source ? renderLightbox(source, label, () => setOpen(false)) : null,
    )
  }

  /**
   * Compacted-message image thumbnail strip: displays up to 3 thumbnails below
   * a compacted summary bubble plus a "还有 N 张" pill when more images exist.
   * Clicking any thumbnail opens the original image lightbox.
   */
  function CompactImageStrip(props) {
    const rawImages = Array.isArray(props.images) ? props.images : []
    const images = rawImages.filter((item) => {
      if (!item) return false
      if (item.kind === 'local') return Boolean(resolveContainedImagePath(props.cwd, item.path))
      return true
    })
    if (images.length === 0) return null
    const shown = images.slice(0, 3)
    const extraCount = Math.max(0, images.length - 3)
    return h(
      'div',
      {
        className: 'fm-ai-compact-images',
        'data-compact-images': String(images.length),
        'data-align': props.align === 'end' ? 'end' : 'start',
      },
      shown.map((item, idx) => {
        if (!item) return null
        if (item.kind === 'attachment' && item.attachment) {
          return h(ImageAttachment, {
            key: 'catt:' + (item.attachment.attachmentId || idx) + ':' + idx,
            sessionId: props.sessionId,
            attachment: item.attachment,
            variant: 'tile',
          })
        }
        if (item.kind === 'url' && item.src) {
          return h(CompactDirectImageTile, {
            key: 'curl:' + item.src,
            src: item.src,
            alt: item.alt || '图片',
          })
        }
        if (item.kind === 'local' && item.path) {
          const safePath = resolveContainedImagePath(props.cwd, item.path)
          if (!safePath) return null
          return h(CompactLocalImageTile, {
            key: 'cloc:' + safePath,
            path: safePath,
            alt: item.alt || basenameOf(item.path) || '图片',
          })
        }
        return null
      }),
      extraCount > 0
        ? h(
            'button',
            {
              type: 'button',
              className: 'fm-ai-compact-img-more',
              'data-compact-img-more': String(extraCount),
              title: `还有 ${extraCount} 张图片，点击展开原文查看全部`,
              onClick: () => {
                if (typeof props.onExpandOriginal === 'function') props.onExpandOriginal()
              },
            },
            `还有 ${extraCount} 张`,
          )
        : null,
    )
  }

  const numberFormat = (() => {
    try {
      return new Intl.NumberFormat('en-US')
    } catch {
      return { format: (value) => String(value) }
    }
  })()

  const useEffectSafe = React && typeof React.useEffect === 'function' ? React.useEffect : null
  const useLayoutEffectSafe =
    React && typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : useEffectSafe
  const useRefSafe = React && typeof React.useRef === 'function' ? React.useRef : (value) => ({ current: value })

  /** Hold a running process title for the native 150ms minimum. */
  function useStableProcessTitle(desired, active) {
    const [displayed, setDisplayed] = React.useState(desired)
    const displayedRef = useRefSafe(displayed)
    const desiredRef = useRefSafe(desired)
    const displayedAtRef = useRefSafe(Date.now())
    if (useEffectSafe) {
      useEffectSafe(() => {
        desiredRef.current = desired
        if (!active || displayedRef.current === desired) return undefined
        const plan = planTitleChange(displayedRef.current, desired, displayedAtRef.current, Date.now())
        if (plan.waitMs <= 0) {
          displayedRef.current = plan.title
          displayedAtRef.current = plan.at
          setDisplayed(plan.title)
          return undefined
        }
        const timer = setTimeout(() => {
          const next = desiredRef.current
          displayedRef.current = next
          displayedAtRef.current = Date.now()
          setDisplayed(next)
        }, plan.waitMs)
        return () => clearTimeout(timer)
      }, [active, desired])
    }
    return active ? displayed : desired
  }

  function iconSvg(size, strokeWidth, ...children) {
    return h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      ...children,
    )
  }

  function renderScissorsSvg(size = 15, crossed = false) {
    return iconSvg(
      size,
      1.4,
      h('circle', { cx: 4.5, cy: 4.5, r: 2 }),
      h('circle', { cx: 4.5, cy: 11.5, r: 2 }),
      h('path', { d: 'M6.2 5.6 13.5 11.5M6.2 10.4 13.5 4.5' }),
      crossed ? h('path', { d: 'M2.2 13.8 13.8 2.2', strokeWidth: 1.6 }) : null,
    )
  }

  function renderUserPencilSvg() {
    return h(
      'span',
      { className: 'fm-tl-user-pencil', title: '用户设定', 'aria-label': '用户设定' },
      iconSvg(11, 1.5, h('path', { d: 'M11.2 2.4a1.7 1.7 0 0 1 2.4 2.4L5.8 12.6l-3.2.8.8-3.2 7.8-7.8Z' })),
    )
  }

  /** Waterfall toolbar button placed strictly BEFORE Sidechat/Copy when phase chapters are enabled. */
  function PhaseCutActionButton(props) {
    const isCut = props.isCut === true
    const label = isCut ? '取消此处阶段分割' : '标记此处为阶段结束'
    return h(
      'button',
      {
        type: 'button',
        className: 'fm-ai-icon-action fm-ai-phase-action ' + (isCut ? 'is-phase-uncut' : 'is-phase-cut'),
        'data-ai-action': isCut ? 'phase-uncut' : 'phase-cut',
        'aria-label': label,
        title: label,
        onClick: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          if (isCut) {
            if (typeof props.onUncut === 'function') props.onUncut()
          } else if (typeof props.onCut === 'function') {
            props.onCut()
          }
        },
      },
      renderScissorsSvg(15, isCut),
    )
  }

  /** Sidechat bypass entry button placed before Copy in normal AI replies. */
  function SidechatActionButton(props) {
    return h(
      'button',
      {
        type: 'button',
        className: 'fm-ai-icon-action fm-ai-sidechat-action',
        'data-ai-action': 'sidechat',
        'aria-label': '顺便问一句',
        title: '基于此回复顺便问一句',
        onClick: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          const rect =
            event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
              ? event.currentTarget.getBoundingClientRect()
              : null
          if (typeof props.onSidechat === 'function') props.onSidechat(rect)
        },
      },
      iconSvg(
        15,
        1.45,
        h('path', {
          d: 'M2.6 3.5h10.8a1 1 0 0 1 1 1v5.9a1 1 0 0 1-1 1H6.8L3.6 13.8v-2.4h-1a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z',
        }),
        h('path', { d: 'M5.4 6.9h5.2' }),
        h('path', { d: 'M5.4 9.1h3.2' }),
      ),
    )
  }

  /** Strict verbatim "带入主对话" action button shown on Sidechat float replies. */
  function BringToMainActionButton(props) {
    return h(
      'button',
      {
        type: 'button',
        className: 'fm-ai-icon-action fm-ai-bring-main-action',
        'data-ai-action': 'bring-to-main',
        'aria-label': '带入主对话',
        title: '将完整原文带入主对话输入框（不自动发送）',
        onClick: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          if (typeof props.onBringToMain === 'function') props.onBringToMain(props.text)
        },
      },
      iconSvg(
        14,
        1.5,
        h('path', { d: 'M6.5 4.2L2.7 8l3.8 3.8' }),
        h('path', { d: 'M3 8h7.2a3.3 3.3 0 0 1 3.3 3.3v1.2' }),
      ),
      h('span', { className: 'fm-ai-bring-main-label' }, '带入主对话'),
    )
  }

  /** Icon copy button with 1.5s check-outline confirmation (native MessageIconActions). */
  function CopyActionButton(props) {
    const [copied, setCopied] = React.useState(false)
    const timerRef = useRefSafe(null)
    if (useEffectSafe) {
      useEffectSafe(
        () => () => {
          if (timerRef.current) clearTimeout(timerRef.current)
        },
        [],
      )
    }
    const label = copied ? '已复制' : '复制'
    return h(
      'button',
      {
        type: 'button',
        className: 'fm-ai-icon-action',
        'data-ai-action': 'copy',
        'aria-label': label,
        title: label,
        'data-copied': copied ? 'true' : undefined,
        onClick: () => {
          if (typeof copyText === 'function') copyText(props.text)
          setCopied(true)
          if (timerRef.current) clearTimeout(timerRef.current)
          if (typeof setTimeout === 'function') {
            timerRef.current = setTimeout(() => {
              timerRef.current = null
              setCopied(false)
            }, 1500)
          }
        },
      },
      primitives.renderIcon(copied ? 'check-outline' : 'copy-outline', 15),
    )
  }

  /**
   * Portals a floating popover/menu to `.fm-root` (`position: fixed`) when `createPortal`
   * and `.fm-root` are available so phase color bars, `.fm-ai-flow` clip-path/overflow,
   * and narrow split AI unit borders never clip it. Falls back cleanly inline in tests.
   */
  function AnchoredFloatingPortal(props) {
    const anchorRef = props.anchorRef
    const onClose = props.onClose
    const align = props.align === 'right' ? 'right' : 'left'
    const prefer = props.prefer === 'below' ? 'below' : 'above'
    const estWidth = Number(props.estWidth) || 260
    const estHeight = Number(props.estHeight) || 180
    const popRef = useRefSafe(null)
    const portalHost =
      createPortal && typeof document !== 'undefined' && typeof document.querySelector === 'function'
        ? document.querySelector('.fm-root')
        : null

    const computeCoords = (measuredW, measuredH) => {
      const anchorEl = anchorRef && anchorRef.current
      const rect =
        anchorEl && typeof anchorEl.getBoundingClientRect === 'function' ? anchorEl.getBoundingClientRect() : null
      const vw = typeof window !== 'undefined' && Number(window.innerWidth) > 0 ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' && Number(window.innerHeight) > 0 ? window.innerHeight : 720
      return computeFloatingAnchorPlacement({
        anchorRect: rect,
        width: measuredW || estWidth,
        height: measuredH || estHeight,
        viewportWidth: vw,
        viewportHeight: vh,
        align,
        prefer,
        margin: 10,
        gap: 6,
      })
    }

    const [coords, setCoords] = React.useState(() => (portalHost ? computeCoords(estWidth, estHeight) : null))

    if (useLayoutEffectSafe) {
      useLayoutEffectSafe(() => {
        if (!portalHost || !popRef.current) return
        const el = popRef.current
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
        const w = Number(el.offsetWidth) > 0 ? Number(el.offsetWidth) : (rect && rect.width) || estWidth
        const hgt = Number(el.offsetHeight) > 0 ? Number(el.offsetHeight) : (rect && rect.height) || estHeight
        const next = computeCoords(w, hgt)
        setCoords((prev) =>
          prev &&
          prev.left === next.left &&
          prev.top === next.top &&
          prev.placement === next.placement &&
          prev.maxHeight === next.maxHeight
            ? prev
            : next,
        )
      }, [portalHost])
    }

    if (useEffectSafe) {
      useEffectSafe(() => {
        if (typeof document === 'undefined') return undefined
        const dismiss = () => {
          if (typeof onClose === 'function') onClose()
        }
        const onPointerDown = (event) => {
          const target = event && event.target
          if (anchorRef && anchorRef.current && anchorRef.current.contains && anchorRef.current.contains(target)) return
          if (popRef.current && popRef.current.contains && popRef.current.contains(target)) return
          dismiss()
        }
        const onKeyDown = (event) => {
          if (event && event.key === 'Escape') dismiss()
        }
        const anchorEl = anchorRef && anchorRef.current
        const flowEl = anchorEl && typeof anchorEl.closest === 'function' ? anchorEl.closest('.fm-ai-flow') : null
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown)
        if (flowEl && typeof flowEl.addEventListener === 'function') {
          flowEl.addEventListener('scroll', dismiss, { passive: true })
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', dismiss, { passive: true })
        }
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown)
          if (flowEl && typeof flowEl.removeEventListener === 'function') {
            flowEl.removeEventListener('scroll', dismiss)
          }
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('resize', dismiss)
          }
        }
      }, [])
    }

    const cls = String(props.className || '') + (portalHost ? ' is-portaled' : '')
    const style =
      portalHost && coords
        ? { left: coords.left + 'px', top: coords.top + 'px', maxHeight: coords.maxHeight + 'px' }
        : undefined
    const node = h(
      'div',
      {
        ref: popRef,
        className: cls,
        role: props.role,
        'aria-label': props['aria-label'],
        'data-placement': portalHost && coords ? coords.placement : undefined,
        style,
        onClick: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
        },
      },
      props.children,
    )
    return portalHost ? createPortal(node, portalHost) : node
  }

  /** Turn-usage pill + click-open breakdown dialog (native TurnUsagePanel). */
  function TurnUsagePill(props) {
    const usage = props.usage
    const compact = props.compact || ''
    const [open, setOpen] = React.useState(false)
    const rootRef = useRefSafe(null)

    if (!usage && !compact) return null
    const labelText = '用量 ' + (compact || formatExactTokens(usage.totalTokens) + ' tok')
    const promptTokens = usage ? Math.max(0, usage.totalTokens - (usage.outputTokens || 0)) : 0
    const cacheHit =
      usage && usage.cacheReadTokens !== undefined
        ? formatCacheHitPercent(usage.cacheReadTokens, promptTokens, 1)
        : null
    const routes =
      usage && Array.isArray(usage.routes)
        ? usage.routes
            .map((route) => [route.provider, route.model].filter(Boolean).join('/'))
            .filter(Boolean)
            .join(', ')
        : ''

    return h(
      'span',
      { ref: rootRef, className: 'fm-ai-usage-wrap' },
      h(
        'button',
        {
          type: 'button',
          className: 'fm-ai-usage-trigger',
          'aria-haspopup': usage ? 'dialog' : undefined,
          'aria-expanded': usage ? (open ? 'true' : 'false') : undefined,
          title: labelText,
          onClick: () => {
            if (usage) setOpen((prev) => !prev)
          },
        },
        primitives.renderIcon('database-outline', 14),
        h('span', { className: 'fm-ai-usage-label' }, labelText),
      ),
      open && usage
        ? h(
            AnchoredFloatingPortal,
            {
              anchorRef: rootRef,
              onClose: () => setOpen(false),
              align: 'left',
              prefer: 'above',
              estWidth: 280,
              estHeight: 196,
              className: 'fm-ai-usage-popover',
              role: 'dialog',
              'aria-label': '本轮用量',
            },
            h(
              'div',
              { className: 'fm-ai-usage-title' },
              h(
                'span',
                { className: 'fm-ai-usage-title-label' },
                primitives.renderIcon('database-outline', 14),
                '本轮用量',
              ),
              h('span', { className: 'fm-ai-usage-title-val' }, formatExactTokens(usage.totalTokens) + ' tok'),
            ),
            h('div', { className: 'fm-ai-usage-rule', 'aria-hidden': 'true' }),
            h(
              'dl',
              { className: 'fm-ai-usage-details', 'data-turn-usage-details': '' },
              routes
                ? [
                    h('dt', { key: 'dt-route' }, '提供方 / 模型'),
                    h('dd', { key: 'dd-route', className: 'fm-ai-usage-route' }, routes),
                  ]
                : null,
              cacheHit !== null
                ? [h('dt', { key: 'dt-hit' }, '缓存命中'), h('dd', { key: 'dd-hit' }, cacheHit + '%')]
                : null,
              h('dt', { key: 'dt-in' }, '未缓存输入'),
              h('dd', { key: 'dd-in' }, formatExactTokens(usage.uncachedInputTokens) + ' tok'),
              usage.cacheReadTokens !== undefined
                ? [
                    h('dt', { key: 'dt-cr' }, '缓存读取'),
                    h('dd', { key: 'dd-cr' }, formatExactTokens(usage.cacheReadTokens) + ' tok'),
                  ]
                : null,
              usage.cacheWriteTokens !== undefined
                ? [
                    h('dt', { key: 'dt-cw' }, '缓存写入'),
                    h('dd', { key: 'dd-cw' }, formatExactTokens(usage.cacheWriteTokens) + ' tok'),
                  ]
                : null,
              h('dt', { key: 'dt-out' }, '输出'),
              h(
                'dd',
                { key: 'dd-out' },
                formatExactTokens(usage.outputTokens) + ' tok',
                usage.reasoningTokens !== undefined
                  ? h(
                      'span',
                      { className: 'fm-ai-usage-reasoning' },
                      '（其中推理 ' + formatExactTokens(usage.reasoningTokens) + ' tok）',
                    )
                  : null,
              ),
            ),
          )
        : null,
    )
  }

  /** Turn-level process control: 33px row, answers stay outside it. */
  function TurnProcessRow(props) {
    const row = props.row
    const open = props.turnOpen !== false
    const foldable = row.foldable === true
    const status = row.status === 'failed' ? 'failed' : row.status === 'stopped' ? 'stopped' : ''
    const start = Number(props.processStartTime) > 0 ? Number(props.processStartTime) : Number(row.startTime) || 0
    const end = Number(props.processEndTime) > 0 ? Number(props.processEndTime) : Number(row.endTime) || 0
    let label = '已完成'
    if (status === 'failed') label = '处理失败'
    else if (status === 'stopped') label = '已停止'
    else if (start > 0 && end > start) label = '已完成，用时 ' + formatRunDuration(end - start)
    return h(
      'div',
      {
        className: 'fm-ai-turn-process',
        'data-turn-process': row.turn,
        'data-status': status || 'done',
        'data-open': open ? 'true' : undefined,
      },
      h(
        'button',
        {
          type: 'button',
          className: 'fm-ai-turn-process-btn',
          disabled: !foldable,
          'aria-expanded': foldable ? (open ? 'true' : 'false') : undefined,
          title: foldable ? (open ? '收起这一回合的过程' : '展开这一回合的过程') : undefined,
          onClick: () => {
            if (foldable && props.onTurnToggle) props.onTurnToggle(row.turn, !open)
          },
        },
        h('span', { className: 'fm-ai-turn-process-label' }, label),
        foldable
          ? h(
              'span',
              { className: 'fm-ai-turn-process-chevron', 'aria-hidden': 'true' },
              primitives.renderIcon(open ? 'chevron-up-outline' : 'chevron-down-outline', 13),
            )
          : null,
      ),
      status ? h('span', { className: 'fm-ai-sr-only' }, status === 'failed' ? '处理失败' : '已停止') : null,
    )
  }

  /** Native live tail: 0.5px divider (after output rows) + RunningWhaleTail + TextShimmer. */
  function RunningTail(props) {
    const [now, setNow] = React.useState(() => Date.now())
    if (useEffectSafe) {
      useEffectSafe(() => {
        if (typeof setInterval !== 'function') return undefined
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [])
    }
    const label = runningTailLabel(props.startTime, now)
    return h(
      'div',
      {
        className: 'fm-ai-running-tail',
        'data-chat-running': '',
        'data-has-divider': props.showDivider ? 'true' : undefined,
        title: label,
      },
      props.showDivider ? h('span', { className: 'fm-ai-running-divider', 'aria-hidden': 'true' }) : null,
      h(
        'span',
        { className: 'fm-ai-running-content' },
        h(primitives.RunningWhaleTail, null),
        h(primitives.TextShimmer, { active: true, className: 'fm-ai-running-text' }, label),
      ),
      h('span', { className: 'fm-ai-sr-only' }, '正在处理'),
    )
  }

  /** Shared commit-chip strip rendered in TurnTailRow (`ChangedFilesCard`) and `PhaseCollapsedRow`. */
  function renderCommitStrip(commits, onClickCommit) {
    if (!Array.isArray(commits) || commits.length === 0) return null
    return h(
      'div',
      { className: 'fm-changed-commits', 'data-turn-commits': commits.length },
      commits.map((c) => {
        const shortSha = c.shortSha || (c.sha ? c.sha.slice(0, 7) : '')
        const isRange = c.isRange === true
        return h(
          'button',
          {
            key: c.sha,
            type: 'button',
            className: 'fm-changed-commit-chip' + (isRange ? ' is-range' : ''),
            'data-commit-sha': shortSha,
            'data-phase-commit-range': isRange ? '1' : undefined,
            title: isRange
              ? `查看本章汇总提交净变动 ${shortSha}`
              : `查看提交 ${shortSha}${c.subject ? ' · ' + c.subject : ''}`,
            onClick: (event) => typeof onClickCommit === 'function' && onClickCommit(c, event),
          },
          h('span', { className: 'fm-changed-commit-dot', 'aria-hidden': 'true' }, isRange ? '⎇' : '●'),
          h('code', { className: 'fm-changed-commit-sha' }, shortSha),
          c.subject ? h('span', { className: 'fm-changed-commit-subj' }, c.subject) : null,
        )
      }),
    )
  }

  /** Turn-tail card: default-collapsed compact bar of files changed during this turn. */
  function ChangedFilesCard(props) {
    const [summary, setSummary] = React.useState(null)
    const [expanded, setExpanded] = React.useState(false)
    const onChangedMetaRef = React.useRef(props.onChangedMeta)
    onChangedMetaRef.current = props.onChangedMeta
    React.useEffect(() => {
      setSummary(null)
      setExpanded(false)
      if (!props.sessionId || !props.seq) return undefined
      let alive = true
      rpc('changesSummary', { sessionId: props.sessionId, seq: props.seq })
        .then((value) => {
          if (alive && value && value.available && value.total > 0) {
            setSummary(value)
            if (typeof onChangedMetaRef.current === 'function' && props.turn) {
              const fileNames = Array.isArray(value.files)
                ? value.files.map((f) => (f && (f.display || f.path)) || '').filter(Boolean)
                : []
              const fileDetails = Array.isArray(value.files)
                ? value.files
                    .filter((f) => f && (f.path || f.display))
                    .map((f) => ({
                      path: String(f.path || f.display),
                      display: String(f.display || f.path),
                      added: Number(f.added) || 0,
                      deleted: Number(f.deleted) || 0,
                    }))
                : []
              onChangedMetaRef.current(props.turn, {
                total: Number(value.total) || fileNames.length,
                added: Number(value.added) || 0,
                deleted: Number(value.deleted) || 0,
                files: fileNames,
                fileDetails,
              })
            }
          }
        })
        .catch(() => {})
      return () => {
        alive = false
      }
    }, [props.sessionId, props.seq])

    const effectiveSummary =
      summary || (props.fallbackSummary && props.fallbackSummary.total > 0 ? props.fallbackSummary : null)
    const commits = Array.isArray(props.commits) ? props.commits.filter((c) => c && c.sha) : []
    if (!effectiveSummary && commits.length === 0) return null
    const latestCommitSha = commits.length > 0 ? commits[commits.length - 1].sha : ''
    const files = effectiveSummary && Array.isArray(effectiveSummary.files) ? effectiveSummary.files : []
    const single = Boolean(effectiveSummary && effectiveSummary.total === 1 && files.length === 1)
    const title = effectiveSummary
      ? single
        ? '已编辑 ' + (files[0].display || files[0].path)
        : '已改动 ' + effectiveSummary.total + ' 个文件'
      : ''
    const openChangedDiff = (file) => {
      const target = (file && (file.path || file.display)) || ''
      if (!target) return
      if (typeof props.onPreviewDiff === 'function') {
        props.onPreviewDiff({
          sessionId: props.sessionId,
          seq: props.seq || props.turnSeq || 0,
          turn: props.turn || 0,
          filePath: target,
          cwd: props.cwd || '',
          commit: latestCommitSha,
        })
        return
      }
      if (typeof props.onPreviewFile === 'function') props.onPreviewFile(target)
    }
    const openCommitManifest = (commitItem, event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      if (!commitItem || !commitItem.sha || typeof props.onPreviewCommitDiff !== 'function') return
      props.onPreviewCommitDiff({
        sessionId: props.sessionId,
        seq: props.seq || props.turnSeq || 0,
        turn: props.turn || 0,
        commit: commitItem.sha,
        shortSha: commitItem.shortSha || commitItem.sha.slice(0, 7),
        subject: commitItem.subject || '',
        cwd: props.cwd || '',
      })
    }

    const commitStrip = renderCommitStrip(commits, openCommitManifest)
    if (!effectiveSummary) {
      return commitStrip ? h('div', { className: 'fm-changed fm-changed-commits-only' }, commitStrip) : null
    }
    const clickableFiles = typeof props.onPreviewDiff === 'function' || typeof props.onPreviewFile === 'function'
    return h(
      'div',
      {
        className: 'fm-changed' + (expanded ? ' is-expanded' : ' is-collapsed'),
        'data-changed-collapsed': expanded ? '0' : '1',
      },
      h(
        'button',
        {
          type: 'button',
          className: 'fm-changed-head fm-changed-clickable',
          'aria-expanded': expanded ? 'true' : 'false',
          onClick: () => setExpanded((prev) => !prev),
        },
        h('span', { className: 'fm-changed-title' }, title),
        h(
          'span',
          { className: 'fm-changed-stat' },
          h('span', { className: 'fm-ai-diff-add' }, '+' + numberFormat.format(Number(effectiveSummary.added) || 0)),
          h('span', { className: 'fm-ai-diff-del' }, '-' + numberFormat.format(Number(effectiveSummary.deleted) || 0)),
        ),
        primitives.renderIcon(expanded ? 'chevron-up-outline' : 'chevron-down-outline', 13, 'fm-changed-chevron'),
      ),
      commitStrip,
      expanded && files.length > 0
        ? h(
            'ul',
            { className: 'fm-changed-list' },
            files.map((file, index) =>
              h(
                'li',
                {
                  key: file.path ? `${file.path}:${index}` : 'changed' + index,
                  className: 'fm-changed-item' + (clickableFiles ? ' fm-changed-clickable' : ''),
                  title: file.path || file.display,
                  onClick: () => openChangedDiff(file),
                },
                h('span', { className: 'fm-changed-path' }, file.display || file.path),
                h(
                  'span',
                  { className: 'fm-changed-fstat' },
                  file.binary
                    ? '二进制'
                    : file.oversized
                      ? '过大'
                      : h(
                          'span',
                          null,
                          h(
                            'span',
                            { className: 'fm-ai-diff-add' },
                            '+' + numberFormat.format(Number(file.added) || 0),
                          ),
                          ' ',
                          h(
                            'span',
                            { className: 'fm-ai-diff-del' },
                            '-' + numberFormat.format(Number(file.deleted) || 0),
                          ),
                        ),
                ),
              ),
            ),
          )
        : null,
    )
  }

  /**
   * Native `PresentedFileCard` equivalent: 60px card with 40x40 `FileTypeIcon`
   * tile, filename + description (swapping to hover preview hint), click-to-preview
   * in the preview panel, right-click context menu, and right-side split button
   * (`folder-open-outline` reveal + `v` action menu).
   */
  function PresentedFileCard(props) {
    const file = props.file || {}
    const [menuOpen, setMenuOpen] = React.useState(false)
    const menuRef = useRefSafe(null)

    const name = basenameOf(file.path)
    const ext = fileExtOf(name, primitives.fileExtension).toUpperCase()
    const desc = cardDescription(file.description, ext || '文件')
    const fullPath = resolveDisplayPath(props.cwd, file.path)
    const triggerPreview = () => {
      if (typeof props.onPreviewFile === 'function') props.onPreviewFile(file)
      else if (typeof props.onOpenFile === 'function') props.onOpenFile(file)
    }

    return h(
      'div',
      {
        className: 'fm-delivered-file',
        'data-presented-file': '',
        'data-menu-open': menuOpen ? 'true' : undefined,
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
          setMenuOpen(true)
        },
      },
      h('button', {
        type: 'button',
        className: 'fm-delivered-card-hit',
        title: fullPath,
        'aria-label': '预览 ' + file.path,
        onClick: triggerPreview,
      }),
      h(
        'span',
        { className: 'fm-delivered-icon', 'aria-hidden': 'true' },
        primitives.FileTypeIcon
          ? h(primitives.FileTypeIcon, { path: file.path, size: 20 })
          : h('span', { className: 'fm-delivered-icon-badge' }, (ext || 'FILE').slice(0, 4)),
      ),
      h(
        'div',
        { className: 'fm-delivered-body' },
        h(
          'div',
          { className: 'fm-delivered-details' },
          h('span', { className: 'fm-delivered-name' }, name),
          h(
            'span',
            { className: 'fm-delivered-desc', 'data-presented-description': '' },
            h('span', { className: 'fm-delivered-desc-text' }, desc),
            h('span', { className: 'fm-delivered-desc-hint' }, '在预览面板预览'),
          ),
        ),
        h(
          'div',
          { ref: menuRef, className: 'fm-delivered-actions' },
          h(
            'div',
            { className: 'fm-delivered-split' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-delivered-split-main',
                title: '在文件管理器中显示',
                'aria-label': '在文件管理器中显示 ' + name,
                onClick: (event) => {
                  event.stopPropagation()
                  if (typeof props.onRevealFile === 'function') props.onRevealFile(file)
                  else if (typeof props.onOpenFile === 'function') props.onOpenFile(file)
                },
              },
              primitives.renderIcon('folder-open-outline', 14),
            ),
            h('span', { className: 'fm-delivered-split-div', 'aria-hidden': 'true' }),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-delivered-split-caret',
                title: '更多操作',
                'aria-label': '更多操作',
                'aria-haspopup': 'menu',
                'aria-expanded': menuOpen ? 'true' : 'false',
                onClick: (event) => {
                  event.stopPropagation()
                  setMenuOpen((prev) => !prev)
                },
              },
              primitives.renderIcon('chevron-down-outline', 12),
            ),
          ),
          menuOpen
            ? h(
                AnchoredFloatingPortal,
                {
                  anchorRef: menuRef,
                  onClose: () => setMenuOpen(false),
                  align: 'right',
                  prefer: 'above',
                  estWidth: 164,
                  estHeight: 176,
                  className: 'fm-delivered-menu',
                  role: 'menu',
                },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-delivered-menu-item',
                    role: 'menuitem',
                    onClick: (event) => {
                      event.stopPropagation()
                      setMenuOpen(false)
                      triggerPreview()
                    },
                  },
                  '在预览面板预览',
                ),
                typeof props.onShowInFiles === 'function'
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-delivered-menu-item',
                        role: 'menuitem',
                        onClick: (event) => {
                          event.stopPropagation()
                          setMenuOpen(false)
                          props.onShowInFiles(file)
                        },
                      },
                      '在文件视图中显示',
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-delivered-menu-item',
                    role: 'menuitem',
                    onClick: (event) => {
                      event.stopPropagation()
                      setMenuOpen(false)
                      if (typeof props.onRevealFile === 'function') props.onRevealFile(file)
                    },
                  },
                  '在文件管理器中显示',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-delivered-menu-item',
                    role: 'menuitem',
                    onClick: (event) => {
                      event.stopPropagation()
                      setMenuOpen(false)
                      if (typeof props.onOpenFile === 'function') props.onOpenFile(file)
                    },
                  },
                  '用默认应用打开',
                ),
                typeof copyText === 'function'
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-delivered-menu-item',
                        role: 'menuitem',
                        onClick: (event) => {
                          event.stopPropagation()
                          setMenuOpen(false)
                          copyText(fullPath)
                        },
                      },
                      '复制文件路径',
                    )
                  : null,
              )
            : null,
        ),
      ),
    )
  }

  /** Native `Deliverables` presented-files grid (single-column for 1 file, 2-column for 2+, fold after 4). */
  function PresentedFilesSection(props) {
    const files = Array.isArray(props.files) ? props.files : []
    const [expanded, setExpanded] = React.useState(false)
    if (files.length === 0) return null
    const collapsible = files.length > 4
    const visible = collapsible && !expanded ? files.slice(0, 4) : files
    return h(
      'div',
      {
        className: 'fm-deliverables',
        'data-after-changes': props.afterChanges ? 'true' : undefined,
      },
      h(
        'div',
        {
          className: 'fm-delivered-grid',
          'data-presented-files-row': '',
          'data-single': files.length === 1 ? 'true' : undefined,
        },
        visible.map((file, idx) =>
          h(PresentedFileCard, {
            key: (file.seq || 0) + ':' + (file.index !== undefined ? file.index : idx) + ':' + file.path,
            file,
            cwd: props.cwd,
            onPreviewFile: props.onPreviewFile,
            onOpenFile: props.onOpenFile,
            onRevealFile: props.onRevealFile,
            onShowInFiles: props.onShowInFiles,
          }),
        ),
      ),
      collapsible
        ? h(
            'button',
            {
              type: 'button',
              className: 'fm-delivered-toggle',
              'aria-expanded': expanded ? 'true' : 'false',
              onClick: () => setExpanded((prev) => !prev),
            },
            h('span', null, expanded ? '收起' : '全部 ' + files.length + ' 个文件'),
            primitives.renderIcon(expanded ? 'chevron-up-outline' : 'chevron-down-outline', 14),
          )
        : null,
    )
  }

  /**
   * Capped, edge-faded, auto-following scrollport for expanded process groups
   * and expanded reasoning blocks (mirrors native `useProcessScroll`).
   *
   * - Starts at bottom and auto-follows new streaming content when opened while `live`.
   * - Scrolling up pauses auto-follow; scrolling back to bottom resumes it.
   * - Starts at top when opened while settled (`!live`).
   */
  function GroupBody(props) {
    const live = props.live === true
    const open = props.open !== false
    const ref = useRefSafe(null)
    const contentRef = useRefSafe(null)
    const [state, setState] = React.useState(null)
    const stateRef = useRefSafe(null)
    const followRef = useRefSafe(null)
    if (followRef.current === null) followRef.current = createProcessFollowState({ live })
    const liveRef = useRefSafe(live)
    liveRef.current = live
    const prevOpenRef = useRefSafe(open)

    const commitFade = (metrics) => {
      const next = groupBodyAttributes(metrics)
      const previous = stateRef.current
      if (
        previous &&
        previous['data-overflow'] === next['data-overflow'] &&
        previous['data-fade-top'] === next['data-fade-top'] &&
        previous['data-fade-bottom'] === next['data-fade-bottom']
      ) {
        return
      }
      stateRef.current = next
      setState(next)
    }

    const sync = (cause) => {
      const node = ref.current
      if (!node) return
      const metrics = {
        scrollTop: node.scrollTop,
        clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight,
      }
      // A closed `<details>` reports 0/0 height; don't consume initialPosition yet.
      if (metrics.clientHeight <= 0 && cause !== 'scroll') {
        commitFade(metrics)
        return
      }
      const step = stepProcessScroll(followRef.current, metrics, cause)
      if (step.scrollTo !== null) {
        if (step.behavior === 'smooth' && typeof node.scrollTo === 'function') {
          const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
          node.scrollTo({ top: step.scrollTo, behavior: reduced ? 'instant' : 'smooth' })
        } else {
          node.scrollTop = step.scrollTo
        }
      }
      commitFade({
        scrollTop: step.scrollTo !== null ? step.scrollTo : node.scrollTop,
        clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight,
      })
    }

    const interrupt = () => {
      const node = ref.current
      if (!node) return
      // Cancel any ongoing smooth scroll so reader input wins immediately.
      if (typeof node.scrollTo === 'function') {
        try {
          node.scrollTo({ top: node.scrollTop, behavior: 'instant' })
        } catch {
          /* jsdom / stub */
        }
      }
    }

    // Re-arm initial positioning whenever the disclosure opens or closes.
    if (useLayoutEffectSafe) {
      useLayoutEffectSafe(() => {
        if (prevOpenRef.current !== open) {
          prevOpenRef.current = open
          if (open) {
            followRef.current = createProcessFollowState({ live: liveRef.current })
            sync('open')
          } else {
            followRef.current.initialPosition = liveRef.current ? 'bottom' : 'top'
            followRef.current.following = false
          }
        }
      }, [open])
    }

    if (useEffectSafe) {
      useEffectSafe(() => {
        const node = ref.current
        if (!node) return undefined
        let frame = 0
        let pendingCause = 'resize'
        const schedule = (cause) => {
          if (cause === 'scroll') pendingCause = 'scroll'
          if (frame) return
          if (typeof requestAnimationFrame === 'function') {
            frame = requestAnimationFrame(() => {
              frame = 0
              const nextCause = pendingCause
              pendingCause = 'resize'
              sync(nextCause)
            })
          } else {
            sync(cause)
          }
        }
        const onScroll = () => schedule('scroll')
        if (typeof node.addEventListener === 'function') {
          node.addEventListener('scroll', onScroll, { passive: true })
        }
        let observer = null
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(() => schedule('resize'))
          observer.observe(node)
          if (contentRef.current) observer.observe(contentRef.current)
        }
        sync('open')
        return () => {
          if (typeof node.removeEventListener === 'function') node.removeEventListener('scroll', onScroll)
          if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
          if (observer) observer.disconnect()
        }
      }, [])

      useEffectSafe(() => {
        sync('resize')
      })
    }

    const cls = ['fm-ai-process-body', props.className || ''].filter(Boolean).join(' ')
    const attrs = Object.assign(
      {
        ref,
        className: cls,
        onWheel: interrupt,
        onTouchStart: interrupt,
        onPointerDown: interrupt,
        onKeyDown: (event) => {
          if (event && !event.defaultPrevented && GROUP_BODY_SCROLL_KEYS.indexOf(event.key) >= 0) interrupt()
        },
      },
      state || {},
    )
    return h('div', attrs, h('div', { ref: contentRef, className: 'fm-ai-process-content' }, props.children))
  }

  /**
   * Assistant reasoning row aligned with native `ReasoningRow.tsx`:
   * - Defaults collapsed (`open: false`) even while streaming (`running = true`).
   * - Shows 1-line shimmering preview of latest completed paragraph with 48px right fade.
   * - Hides preview & separator dot while expanded (`keepContentWhenOpen: false`).
   * - Sticky header + bounded `GroupBody` scrollport with streaming auto-follow-bottom.
   */
  function ReasoningBlock(props) {
    const block = props.block || {}
    const text = String(block.text || '')
    const running = props.running === true
    const hasControlledOpen = typeof props.controlledOpen === 'boolean'
    const [isOpen, setIsOpen] = React.useState(hasControlledOpen ? props.controlledOpen : false)
    const effectiveOpen = hasControlledOpen ? props.controlledOpen : isOpen
    const handleOpenChange = (next) => {
      setIsOpen(next)
      if (typeof props.onUserOpenChange === 'function') props.onUserOpenChange(next)
    }
    const preview = reasoningPreview(text, { running })
    const collapsedContent = preview
      ? [
          h('span', {
            key: 'sep',
            className: 'fm-ai-reasoning-sep',
            'data-shimmer-decoration': '',
            'aria-hidden': 'true',
          }),
          h(
            'span',
            {
              key: 'sum',
              className: 'fm-ai-reasoning-preview',
              'data-streaming': running ? 'true' : undefined,
              title: preview,
            },
            h('span', { className: 'fm-ai-reasoning-preview-text' }, h(primitives.TextShimmer, null, preview)),
          ),
        ]
      : null
    const body =
      typeof renderMarkdown === 'function'
        ? renderMarkdown(text, {
            sessionId: props.sessionId,
            messageId: props.messageId || 'reasoning',
            blockIndex: Number(props.blockIndex) || 0,
            streaming: running,
          })
        : h('div', { className: 'fm-ai-text' }, text)
    return h(
      Disclosure,
      {
        className: 'fm-ai-reasoning',
        attributes: {
          'data-variant': 'think',
          'data-state': running ? 'running' : 'ok',
          'data-preview': preview || undefined,
        },
        icon: primitives.renderIcon('think-outline', 14),
        title: '思考',
        running,
        open: false,
        controlledOpen: hasControlledOpen ? props.controlledOpen : undefined,
        expandable: true,
        keepContentWhenOpen: false,
        onOpenChange: handleOpenChange,
        collapsedContent: collapsedContent
          ? h(
              React.Fragment || 'span',
              null,
              collapsedContent,
              running ? h('span', { key: 'sr', className: 'fm-ai-sr-only' }, '正在思考') : null,
            )
          : running
            ? h('span', { className: 'fm-ai-sr-only' }, '正在思考')
            : null,
      },
      h(
        GroupBody,
        { live: running, open: effectiveOpen, className: 'fm-ai-reasoning-scroll' },
        h('div', { className: 'fm-ai-reasoning-body fm-ai-md fm-ai-md-compact' }, body),
      ),
    )
  }

  /**
   * Native-aligned tool row:
   * - Single 16x16 leading SVG icon swapping in-place to chevron on hover/open.
   * - Tertiary color at rest, secondary on hover, TextShimmer while running.
   * - Monochrome `+N -M` diff stats turning green/red only on hover or while open.
   * - Expanded body reuses native `DiffBlock` / `TerminalBlock` when available,
   *   falling back to native 2-column `.fm-ai-io-card` (`IN` / `OUT` subgrid).
   */
  function ToolRow(props) {
    const row = props.row
    const model = toolRowModel(row)
    const diff = model.diff
    const running = model.state === 'running' || model.state === 'preparing'
    const settledWithCue = model.state === 'error' || model.state === 'stopped'

    // Native `PresentRow` layout: "交付文件  已交付  <paths>" + rounded `<pre>` output (no IN/OUT).
    if (model.name === 'present') {
      const details =
        (row.result ? String(row.result) : '') ||
        (row.error && row.error.name ? row.error.name + ': ' + (row.error.code || '') : '')
      const expandable = model.state !== 'preparing' && details !== ''
      const presentCollapsed =
        model.state === 'preparing'
          ? null
          : h(
              'span',
              { className: 'fm-ai-present-summary' },
              h('span', { className: 'fm-ai-present-status' }, model.presentStatus || model.stateText),
              model.summary
                ? h('span', { className: 'fm-ai-present-paths', title: model.summary }, model.summary)
                : null,
            )
      return h(
        Disclosure,
        {
          className: 'fm-ai-tool fm-ai-present-row',
          rowKind: 'tool',
          attributes: {
            'data-state': model.state,
            'data-variant': 'present',
            'data-tool': 'present',
          },
          icon: primitives.toolIcon(model.variant, 'present', 14),
          title: model.action,
          running,
          expandable,
          keepContentWhenOpen: true,
          collapsedContent: presentCollapsed,
        },
        expandable
          ? h('div', { className: 'fm-ai-tool-body' }, h('pre', { className: 'fm-ai-present-output' }, details))
          : null,
      )
    }

    const toolImages = Array.isArray(row.images) ? row.images : []
    const detailsModel = buildToolDetailsModel(row)
    const hasDetails = Boolean(detailsModel || row.arguments || row.result || toolImages.length > 0)
    const expandable = model.state !== 'preparing' && hasDetails
    const fetchUrl = model.state === 'ok' ? webFetchHref(row) : undefined
    const isWait = model.name === 'wait_agent'
    const displayTitle = isWait && detailsModel && detailsModel.summary ? detailsModel.summary : model.action
    const displaySummary = isWait ? '' : model.summary

    const collapsedContent = [
      displaySummary
        ? h('span', { key: 'sep', className: 'fm-ai-tool-sep', 'data-shimmer-decoration': '', 'aria-hidden': 'true' })
        : null,
      displaySummary
        ? fetchUrl
          ? h(
              'a',
              {
                key: 'sum',
                className: 'fm-ai-tool-detail fm-ai-tool-web-link',
                href: fetchUrl,
                target: '_blank',
                rel: 'noopener noreferrer',
                title: fetchUrl,
                onClick: (event) => event.stopPropagation(),
              },
              fetchUrl,
            )
          : h(
              'span',
              {
                key: 'sum',
                className:
                  'fm-ai-tool-detail' +
                  (model.state === 'error'
                    ? ' fm-ai-tool-error'
                    : model.state === 'stopped'
                      ? ' fm-ai-tool-stopped'
                      : ''),
                title: model.summaryTitle,
              },
              h(primitives.TextShimmer, null, displaySummary),
            )
        : null,
      model.exitCode !== null
        ? h('span', { key: 'exit', className: 'fm-ai-tool-exit', title: '退出码' }, String(model.exitCode))
        : null,
      diff && !settledWithCue
        ? h(
            'span',
            { key: 'diff', className: 'fm-ai-tool-diff' },
            h('span', { className: 'fm-ai-diff-add' }, '+' + diff.added),
            ' ',
            h('span', { className: 'fm-ai-diff-del' }, '-' + diff.removed),
          )
        : null,
      h('span', { key: 'sr', className: 'fm-ai-sr-only' }, model.stateText),
    ]

    const renderIoCard = (inputText, outputText, isError) =>
      h(
        'div',
        { className: 'fm-ai-io-card' },
        inputText
          ? h(
              'div',
              { className: 'fm-ai-io-section' },
              h('span', { className: 'fm-ai-io-label' }, 'IN'),
              h('span', { className: 'fm-ai-io-text' }, inputText),
            )
          : null,
        inputText && outputText ? h('span', { className: 'fm-ai-io-divider', 'aria-hidden': 'true' }) : null,
        outputText
          ? h(
              'div',
              { className: 'fm-ai-io-section' },
              h('span', { className: 'fm-ai-io-label' }, 'OUT'),
              h('span', { className: 'fm-ai-io-text', 'data-error': isError ? 'true' : undefined }, outputText),
            )
          : null,
      )

    const renderWebFallback = (webProps) => {
      if (webProps.kind === 'fetch') {
        const href = safeHttpUrl(webProps.url)
        return h(
          'div',
          { className: 'fm-ai-web-card fm-ai-tool-primitive-card', 'data-web': 'fetch' },
          href
            ? h(
                'a',
                { className: 'fm-ai-link fm-ai-web-fetch-url', href, target: '_blank', rel: 'noopener noreferrer' },
                webProps.url,
              )
            : h('span', { className: 'fm-ai-web-fetch-url' }, webProps.url),
          h(
            'div',
            { className: 'fm-ai-web-fetch-meta' },
            h('span', null, 'HTTP ' + webProps.statusCode),
            webProps.truncated ? h('span', null, '内容已截断') : null,
          ),
        )
      }
      return h(
        'div',
        { className: 'fm-ai-web-card fm-ai-tool-primitive-card', 'data-web': 'search' },
        webProps.answer ? h('div', { className: 'fm-ai-md fm-ai-md-compact' }, renderMarkdown(webProps.answer)) : null,
        webProps.sources.length > 0
          ? h(
              'ol',
              { className: 'fm-ai-web-sources' },
              webProps.sources.map((src, idx) => {
                const safeHref = safeHttpUrl(src.url)
                return h(
                  'li',
                  { key: idx, className: 'fm-ai-web-source' },
                  safeHref
                    ? h(
                        'a',
                        { className: 'fm-ai-link', href: safeHref, target: '_blank', rel: 'noopener noreferrer' },
                        src.title || safeHref,
                      )
                    : h('span', { className: 'fm-ai-link' }, src.title || src.url || ''),
                  src.snippet ? h('div', { className: 'fm-ai-web-snippet' }, src.snippet) : null,
                )
              }),
            )
          : !webProps.answer
            ? h('div', { className: 'fm-ai-web-empty' }, '未找到结果')
            : null,
      )
    }

    const renderExpandedBody = () => {
      if (!hasDetails) return null
      const diffHunks = primitives.DiffBlock ? buildDiffHunks(row) : null
      if (diffHunks && primitives.DiffBlock) {
        return h(
          'div',
          { className: 'fm-ai-tool-body' },
          h(primitives.DiffBlock, {
            diffs: diffHunks,
            labels: primitives.DIFF_BLOCK_LABELS,
            maxLines: 16,
            className: 'fm-ai-tool-primitive-card',
          }),
          model.state === 'error' && row.result ? renderIoCard('', String(row.result), true) : null,
        )
      }
      const termProps = primitives.TerminalBlock ? buildTerminalProps(row, model, props.cwd) : null
      if (termProps && primitives.TerminalBlock) {
        return h(
          'div',
          { className: 'fm-ai-tool-body' },
          h(
            primitives.TerminalBlock,
            Object.assign({}, termProps, {
              maxLines: Infinity,
              labels: primitives.TERMINAL_BLOCK_LABELS,
              className: 'fm-ai-tool-terminal-card',
            }),
          ),
        )
      }
      const webProps = buildWebProps(row, model)
      if (webProps) {
        return h(
          'div',
          { className: 'fm-ai-tool-body' },
          primitives.WebBlock
            ? h(
                primitives.WebBlock,
                Object.assign({}, webProps, {
                  labels: primitives.WEB_BLOCK_LABELS,
                  className: 'fm-ai-tool-primitive-card fm-ai-tool-web-card',
                }),
              )
            : renderWebFallback(webProps),
        )
      }
      const readProps = primitives.ReadBlock ? buildReadProps(row, model, props.cwd) : null
      if (readProps && primitives.ReadBlock) {
        return h(
          'div',
          { className: 'fm-ai-tool-body' },
          h(
            primitives.ReadBlock,
            Object.assign({}, readProps, {
              maxLines: 8,
              labels: primitives.READ_BLOCK_LABELS,
              className: 'fm-ai-tool-primitive-card',
            }),
          ),
        )
      }
      const searchProps = primitives.SearchBlock ? buildSearchProps(row, model) : null
      if (searchProps && primitives.SearchBlock) {
        return h(
          'div',
          { className: 'fm-ai-tool-body' },
          h(
            primitives.SearchBlock,
            Object.assign({}, searchProps, {
              maxLines: 8,
              labels: primitives.SEARCH_BLOCK_LABELS,
              className: 'fm-ai-tool-primitive-card',
            }),
          ),
        )
      }
      if (detailsModel) {
        return h(
          'div',
          { className: 'fm-ai-tool-body' },
          h(ToolDetailsView, {
            model: detailsModel,
            sessionId: props.sessionId,
            cwd: props.cwd,
            onOpenFile: props.onPreviewFile || props.onOpenFile,
          }),
        )
      }
      if (toolImages.length > 0) {
        return h(
          'div',
          { className: 'fm-ai-tool-body fm-ai-tool-images-body' },
          h(MessageImageGallery, { sessionId: props.sessionId, images: toolImages, align: 'start' }),
          row.result ? h('pre', { className: 'fm-ai-present-output' }, String(row.result)) : null,
        )
      }
      const inputText = row.arguments ? formatToolInput(row.arguments) : ''
      const outputText = row.result ? String(row.result) : ''
      return h('div', { className: 'fm-ai-tool-body' }, renderIoCard(inputText, outputText, model.state === 'error'))
    }

    return h(
      Disclosure,
      {
        className: 'fm-ai-tool',
        rowKind: 'tool',
        attributes: {
          'data-state': model.state,
          'data-variant': model.variant,
          'data-tool': model.name || undefined,
        },
        icon: primitives.toolIcon(model.variant, model.name, 14),
        title: displayTitle,
        running,
        expandable,
        keepContentWhenOpen: true,
        collapsedContent,
      },
      renderExpandedBody(),
    )
  }

  /**
   * Native `ToolDetails` equivalent (`packages/client/ui-tool/src/client/tool/components/ToolDetails.tsx`):
   * compact card with `调用结果` caption, item heading/badge/status, key-value `<dl>` fields,
   * optional markdown prose, and collapsible nested `<details>` groups (e.g. `任务内容`).
   */
  function renderToolDetailItem(item, index, opts) {
    const status = item && item.status ? item.status : null
    const fields = Array.isArray(item && item.fields) ? item.fields : []
    const groups = Array.isArray(item && item.groups) ? item.groups : []
    return h(
      'li',
      { key: index, className: 'fm-ai-details-item' },
      item.title !== undefined
        ? h(
            'div',
            { className: 'fm-ai-details-heading', 'data-has-status': status ? 'true' : undefined },
            status
              ? h(
                  'span',
                  { className: 'fm-ai-details-status', role: 'img', 'aria-label': status.label },
                  status.value === 'completed'
                    ? primitives.renderIcon('check-outline', 14)
                    : status.value === 'in_progress'
                      ? primitives.renderIcon('play-outline', 14)
                      : h('span', { className: 'fm-ai-details-pending' }),
                )
              : null,
            h('span', { className: 'fm-ai-details-text' }, item.title),
            item.badge
              ? h(
                  'span',
                  { className: 'fm-ai-details-badge', 'data-tone': item.badge.tone || 'neutral' },
                  item.badge.label,
                )
              : null,
            status ? h('span', { className: 'fm-ai-details-status-text' }, status.label) : null,
          )
        : null,
      item.subtitle !== undefined ? h('div', { className: 'fm-ai-details-subtitle' }, item.subtitle) : null,
      item.description !== undefined ? h('p', { className: 'fm-ai-details-desc' }, item.description) : null,
      fields.length > 0
        ? h(
            'dl',
            { className: 'fm-ai-details-fields' },
            fields.map((field, fIdx) =>
              h(
                'div',
                { key: field.label + ':' + fIdx, className: 'fm-ai-details-field' },
                h('dt', null, field.label),
                h('dd', null, field.value),
              ),
            ),
          )
        : null,
      item.markdown !== undefined
        ? h(
            'div',
            { className: 'fm-ai-details-prose fm-ai-md fm-ai-md-compact' },
            renderMarkdown(item.markdown, {
              sessionId: opts.sessionId,
              cwd: opts.cwd,
              onOpenFile: opts.onOpenFile,
            }),
          )
        : null,
      groups.map((group, gIdx) =>
        h(
          'details',
          { key: 'g:' + gIdx, className: 'fm-ai-details-group' },
          h(
            'summary',
            null,
            primitives.renderIcon('chevron-right-outline', 13, 'fm-ai-details-group-chevron'),
            h('span', null, group.label),
          ),
          h(
            'ul',
            { className: 'fm-ai-details-list' },
            (group.items || []).map((child, cIdx) => renderToolDetailItem(child, cIdx, opts)),
          ),
        ),
      ),
    )
  }

  function ToolDetailsView(props) {
    const model = props.model
    if (!model) return null
    const items = Array.isArray(model.items) ? model.items : []
    const opts = { sessionId: props.sessionId, cwd: props.cwd, onOpenFile: props.onOpenFile }
    return h(
      'div',
      {
        className: 'fm-ai-details',
        'data-compact': model.compact ? 'true' : undefined,
        'data-caption': model.caption !== undefined ? 'true' : undefined,
      },
      model.caption !== undefined ? h('div', { className: 'fm-ai-details-caption' }, model.caption) : null,
      items.length === 0
        ? h('p', { className: 'fm-ai-details-empty' }, model.empty || '暂无结果')
        : h(
            'ul',
            { className: 'fm-ai-details-list' },
            items.map((item, idx) => renderToolDetailItem(item, idx, opts)),
          ),
    )
  }

  /**
   * Native `ContextInjectionRow` equivalent (`packages/client/ui-chat/src/client/chat/ContextInjectionRow.tsx`):
   * compact 24px process disclosure line (`上下文注入 · <producer> · <summary>`) for mid-turn
   * subagent settlements, task/agent relays, and repeat-tool reminders folded inside ProcessGroup.
   */
  function ContextInjectionRow(props) {
    const row = props.row || {}
    const model = contextInjectionModel(row)
    const MAX_CONTEXT_CHARS = 20000
    const rawText = String(model.text || '')
    const bodyText =
      rawText.length > MAX_CONTEXT_CHARS
        ? rawText.slice(0, MAX_CONTEXT_CHARS) + '\n… 已截断，共 ' + rawText.length + ' 字符'
        : rawText
    const collapsedParts = []
    if (model.producerLabel) {
      collapsedParts.push(h('span', { key: 'sep-src', className: 'fm-ai-context-sep', 'aria-hidden': 'true' }))
      collapsedParts.push(
        h('span', { key: 'src', className: 'fm-ai-context-source', 'data-context-source': '' }, model.producerLabel),
      )
    }
    if (model.summary) {
      collapsedParts.push(h('span', { key: 'sep-sum', className: 'fm-ai-context-sep', 'aria-hidden': 'true' }))
      collapsedParts.push(
        h(
          'span',
          { key: 'sum', className: 'fm-ai-context-summary', 'data-context-summary': '', title: model.summary },
          model.summary,
        ),
      )
    }
    const showOpaqueFields = model.form !== 'notice' && model.extraFields.length > 0
    const hasBody = Boolean(bodyText || model.relaySender || showOpaqueFields)
    return h(
      Disclosure,
      {
        className: 'fm-ai-context',
        rowKind: 'context',
        attributes: {
          'data-context-injection': '',
          'data-context-kind': (row.source && row.source.kind) || '',
        },
        icon: primitives.renderIcon(model.icon, 14),
        title: model.title,
        collapsedContent: collapsedParts.length > 0 ? h(React.Fragment, null, ...collapsedParts) : null,
        keepContentWhenOpen: true,
        open: false,
        expandable: hasBody,
      },
      hasBody
        ? h(
            'div',
            {
              className: 'fm-ai-context-body',
              'data-context-injection-body': '',
              'data-context-form': model.form || undefined,
            },
            model.form === 'relay' && model.relaySender
              ? h(
                  'p',
                  { className: 'fm-ai-context-relay', 'data-context-relay-sender': '' },
                  '来自会话 ' + model.relaySender,
                )
              : null,
            bodyText ? h('pre', { className: 'fm-ai-context-text', 'data-context-text': '' }, bodyText) : null,
            showOpaqueFields
              ? h(
                  'dl',
                  { className: 'fm-ai-context-fields', 'data-context-fields': '' },
                  model.extraFields.map((field) =>
                    h(
                      'div',
                      { key: field.key, className: 'fm-ai-context-field' },
                      h('dt', { className: 'fm-ai-context-field-key' }, field.key),
                      h('dd', { className: 'fm-ai-context-field-val' }, field.value),
                    ),
                  ),
                )
              : null,
          )
        : null,
    )
  }

  /**
   * Native `TurnTriggerNodeView` equivalent (`packages/client/ui-chat/src/client/chat/TurnTriggerNodeView.tsx`):
   * expandable rounded card for background subagent completions, agent/team relays,
   * schedules, jobs, webhooks, and compact continuation receipts.
   */
  function TurnTriggerRow(props) {
    const row = props.row || {}
    const [open, setOpen] = React.useState(false)
    const details = turnTriggerDetails(row)
    if (details.compact) {
      return h(
        'div',
        { className: 'fm-ai-turn-continuation', 'data-generation-continuation': '' },
        h('span', { className: 'fm-ai-trigger-icon', 'aria-hidden': 'true' }, primitives.renderIcon(details.icon, 14)),
        h('span', null, details.title),
      )
    }
    const clock = formatTriggerClock(row.time)
    const rawText = String(row.text || '')
    const MAX_TRIGGER_CHARS = 20000
    const bodyText =
      rawText.length > MAX_TRIGGER_CHARS
        ? rawText.slice(0, MAX_TRIGGER_CHARS) + '\n… 已截断，共 ' + rawText.length + ' 字符'
        : rawText
    return h(
      'section',
      { className: 'fm-ai-turn-trigger', 'data-turn-trigger': '', 'data-open': open ? 'true' : undefined },
      h(
        'button',
        {
          type: 'button',
          className: 'fm-ai-trigger-header',
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => setOpen((prev) => !prev),
        },
        h('span', { className: 'fm-ai-trigger-icon', 'aria-hidden': 'true' }, primitives.renderIcon(details.icon, 14)),
        h('span', { className: 'fm-ai-trigger-title' }, details.title),
        clock
          ? h(
              'time',
              {
                className: 'fm-ai-trigger-time',
                dateTime: row.time ? new Date(row.time).toISOString() : undefined,
              },
              clock,
            )
          : null,
        primitives.renderIcon(
          'chevron-down-outline',
          12,
          open ? 'fm-ai-trigger-chevron fm-ai-trigger-chevron-open' : 'fm-ai-trigger-chevron',
        ),
      ),
      open
        ? h(
            'div',
            { className: 'fm-ai-trigger-body' },
            h('p', { className: 'fm-ai-trigger-explanation' }, '这条通知触发了本轮回复。'),
            bodyText
              ? h(
                  'div',
                  { className: 'fm-ai-trigger-content' },
                  h('pre', { className: 'fm-ai-trigger-text', 'data-context-text': '' }, bodyText),
                )
              : null,
          )
        : null,
    )
  }

  /**
   * Turn-level tail: ChangedFilesCard, PresentedFilesSection, SVG icon actions
   * (copy -> check, branch), TurnUsagePanel popover, and timestamp.
   */
  function TurnTailRowView(props) {
    const tail = props.row || {}
    const hideMetaRow = props.hideMetaRow === true || props.running === true
    const text = String(tail.text || '')
    const fork = props.onFork && tail.forkSeq ? tail.forkSeq : 0
    const reveal = props.alwaysReveal === true ? 'always' : 'hover'
    const presented = Array.isArray(tail.presented) ? tail.presented : []
    const commits = Array.isArray(tail.commits) ? tail.commits : []
    const hasChangedCard = Boolean(
      tail.changesSeq || (tail.fallbackChanges && tail.fallbackChanges.total > 0) || commits.length > 0,
    )
    if (hideMetaRow && !hasChangedCard && presented.length === 0) return null
    return h(
      'div',
      {
        className: 'fm-ai-turn-tail',
        'data-row-kind': 'turn-tail',
        'data-turn': tail.turn,
        'data-actions-reveal': reveal,
      },
      hasChangedCard
        ? h(ChangedFilesCard, {
            sessionId: props.sessionId,
            seq: tail.changesSeq || 0,
            turnSeq: tail.diffSeq || tail.seq || 0,
            turn: tail.turn,
            cwd: props.cwd,
            fallbackSummary: tail.fallbackChanges || null,
            commits,
            onPreviewFile: props.onPreviewFile,
            onPreviewDiff: props.onPreviewDiff,
            onPreviewCommitDiff: props.onPreviewCommitDiff,
            onChangedMeta: props.onChangedMeta,
          })
        : null,
      presented.length > 0
        ? h(PresentedFilesSection, {
            files: presented,
            cwd: props.cwd,
            afterChanges: hasChangedCard,
            onPreviewFile: props.onPreviewFile,
            onOpenFile: props.onOpenFile,
            onRevealFile: props.onRevealFile,
            onShowInFiles: props.onShowInFiles,
          })
        : null,
      hideMetaRow
        ? null
        : h(
            'div',
            { className: 'fm-ai-meta fm-ai-icon-actions', 'data-clock': 'end' },
            props.pureFloatMode
              ? [
                  text && typeof props.onBringToMain === 'function'
                    ? h(BringToMainActionButton, { key: 'bring-main', text, onBringToMain: props.onBringToMain })
                    : null,
                  text ? h(CopyActionButton, { key: 'copy', text }) : null,
                ]
              : [
                  props.phaseChaptersEnabled === true &&
                  Number(tail.turn) > 0 &&
                  (props.isPhaseCut ? typeof props.onPhaseUncut === 'function' : typeof props.onPhaseCut === 'function')
                    ? h(PhaseCutActionButton, {
                        key: 'phase-cut',
                        isCut: props.isPhaseCut === true,
                        onCut: () => props.onPhaseCut({ turn: Number(tail.turn) || 0, seq: Number(tail.seq) || 0 }),
                        onUncut: () => props.onPhaseUncut({ turn: Number(tail.turn) || 0, seq: Number(tail.seq) || 0 }),
                      })
                    : null,
                  text && typeof props.onSidechat === 'function'
                    ? h(SidechatActionButton, {
                        key: 'sidechat',
                        onSidechat: (anchorRect) =>
                          props.onSidechat({
                            seq: tail.forkSeq || tail.seq || 0,
                            turn: tail.turn || 0,
                            anchorRect,
                          }),
                      })
                    : null,
                  text ? h(CopyActionButton, { key: 'copy', text }) : null,
                  fork
                    ? h(
                        'button',
                        {
                          key: 'fork',
                          type: 'button',
                          className: 'fm-ai-icon-action',
                          'data-ai-action': 'fork',
                          'aria-label': '在新对话中分支',
                          title: '在新对话中分支',
                          onClick: () => props.onFork(fork),
                        },
                        primitives.renderIcon('branch-outline', 15),
                      )
                    : null,
                ],
            tail.usage || tail.tokenUsage || rowTime(tail)
              ? h(
                  'span',
                  { className: 'fm-ai-end-info' },
                  tail.usage || tail.tokenUsage
                    ? h(TurnUsagePill, { usage: tail.tokenUsage || null, compact: tail.usage || '' })
                    : null,
                  rowTime(tail) ? h('span', { className: 'fm-ai-time-end' }, rowTime(tail)) : null,
                )
              : null,
          ),
    )
  }

  const TurnTailRow =
    typeof React.memo === 'function' ? React.memo(TurnTailRowView, sameTurnTailRowProps) : TurnTailRowView

  /**
   * Native `ChatGroupSeat` equivalent: pure activity icon + category title
   * (no non-native step-count suffix), shimmer while live, bounded scrollport
   * with streaming auto-follow-bottom.
   */
  function ProcessRow(props) {
    const row = props.row
    const members = row.rows || []
    const hasProcessOpen = typeof props.processOpen === 'boolean'
    const [isOpen, setIsOpen] = React.useState(hasProcessOpen ? props.processOpen : false)
    const effectiveOpen = hasProcessOpen ? props.processOpen : isOpen
    const handleOpenChange = (next) => {
      setIsOpen(next)
      if (typeof props.onProcessOpenChange === 'function') {
        props.onProcessOpenChange(props.mountId || row.firstMemberKey || row.key, row.turn || 0, next)
      }
    }
    const openReasoningSet =
      typeof props.openReasoningSig === 'string' && props.openReasoningSig.length > 0
        ? new Set(props.openReasoningSig.split('\u0000').filter(Boolean))
        : null
    const activity = processActivity(members)
    const live = row.live === true || activity.running !== ''
    const title = useStableProcessTitle(live ? processLiveTitle(activity) : processTitle(activity), live)
    const activityKind = activity.running || (activity.counts[0] && activity.counts[0].kind) || 'thinking'
    return h(
      Disclosure,
      {
        className: 'fm-ai-process',
        rowKind: row.kind === 'tool-group' ? 'tool-group' : 'process',
        attributes: {
          'data-process-activity': activityKind,
          'data-live': live ? 'true' : undefined,
        },
        icon: primitives.activityIcon(activityKind, 14),
        title,
        running: live,
        open: false,
        controlledOpen: hasProcessOpen ? props.processOpen : undefined,
        expandable: true,
        keepContentWhenOpen: true,
        onOpenChange: handleOpenChange,
      },
      h(
        GroupBody,
        { live, open: effectiveOpen },
        members.map((member, index) =>
          h(ConversationRow, {
            key: member.key || index,
            row: member,
            sessionId: props.sessionId,
            cwd: props.cwd,
            mathReady: props.mathReady,
            onPreviewFile: props.onPreviewFile,
            onOpenFile: props.onOpenFile,
            resolveFileMention: props.resolveFileMention,
            reasoningOpen:
              typeof props.onReasoningOpenChange === 'function'
                ? Boolean(openReasoningSet && openReasoningSet.has(member.key))
                : undefined,
            onReasoningOpenChange: props.onReasoningOpenChange,
            turnTokens: 0,
            onFork: null,
            showMeta: false,
          }),
        ),
      ),
    )
  }

  /** Unified with ProcessRow so legacy `tool-group` rows get identical native chrome. */
  function ToolGroupRow(props) {
    return h(ProcessRow, props)
  }

  /** Native turn error / stopped / max-tokens notice row with StateDot + code badge. */
  function NoticeRow(props) {
    const row = props.row || {}
    const isError = row.tone === 'error' || row.reasonKind === 'error'
    const isMaxTokens = row.reasonKind === 'max-tokens'
    const isStopped =
      !isError &&
      !isMaxTokens &&
      (row.reasonKind === 'aborted' || row.reasonKind === 'interrupted' || row.tone === 'warn' || row.text === '已中断')
    const dotState = isError ? 'error' : isMaxTokens ? 'warning' : 'idle'
    const heading = isError
      ? row.code === 'ACCOUNT_SIGNED_OUT' || row.code === 'INTERRUPTED'
        ? '任务已停止'
        : '本轮运行失败'
      : isMaxTokens
        ? '已达到输出 token 上限'
        : isStopped
          ? '任务已停止'
          : ''
    const message = isStopped && row.text === '已中断' ? '' : String(row.text || '')
    const code = row.code && row.code !== 'INTERRUPTED' ? String(row.code) : ''
    return h(
      'div',
      {
        className: 'fm-ai-row fm-ai-turn-error',
        role: 'status',
        'data-row-kind': 'notice',
        'data-tone': row.tone || (isError ? 'error' : 'warn'),
      },
      h(primitives.StateDot, { state: dotState, size: 6, className: 'fm-ai-turn-error-dot' }),
      h(
        'div',
        { className: 'fm-ai-turn-error-copy' },
        heading
          ? h(
              'span',
              {
                className: isError
                  ? 'fm-ai-turn-error-title'
                  : isMaxTokens
                    ? 'fm-ai-max-tokens-title'
                    : 'fm-ai-turn-stopped-title',
              },
              heading,
            )
          : null,
        message ? h('span', { className: 'fm-ai-turn-error-msg' }, message) : null,
      ),
      code ? h('code', { className: 'fm-ai-turn-error-code' }, code) : null,
    )
  }

  function PendingRow(props) {
    const row = props.row
    return h(
      'div',
      {
        className: 'fm-ai-row fm-ai-user fm-ai-pending',
        'data-row-kind': 'pending',
        'data-pending-request-id': row.requestId || '',
      },
      h('div', { className: 'fm-ai-bubble fm-ai-pending-bubble' }, row.text),
      h(
        'div',
        { className: 'fm-ai-meta', style: { opacity: 1 } },
        h('span', { className: 'fm-ai-pending-state' }, pendingLabel(row)),
      ),
    )
  }

  function ApprovalRow(props) {
    const row = props.row
    const payload = row.approval && typeof row.approval === 'object' ? row.approval : row
    const title = payload.title || payload.toolName || '审批请求'
    const command = payload.command || payload.reason || ''
    const eventId = payload.eventId || row.eventId || ''
    const busy = Boolean(props.deciding)
    return h(
      'div',
      { className: 'fm-ai-card fm-ai-approval', 'data-row-kind': 'approval', 'data-event-id': eventId },
      h('div', { className: 'fm-ai-card-title' }, title),
      command ? h('pre', { className: 'fm-ai-pre' }, command) : null,
      h(
        'div',
        { className: 'fm-ai-card-actions' },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-dialog-btn',
            disabled: busy || !props.onApproval,
            onClick: () => props.onApproval && props.onApproval(row, 'allowed-once'),
          },
          '允许本次',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-dialog-btn',
            disabled: busy || !props.onApproval,
            onClick: () => props.onApproval && props.onApproval(row, 'rejected'),
          },
          '拒绝',
        ),
      ),
    )
  }

  function QuestionRow(props) {
    const row = props.row
    const payload = row.question && typeof row.question === 'object' ? row.question : row
    const questions = Array.isArray(payload.questions) ? payload.questions : []
    const eventId = payload.eventId || row.eventId || ''
    return h(
      'div',
      { className: 'fm-ai-card fm-ai-question', 'data-row-kind': 'question', 'data-event-id': eventId },
      h('div', { className: 'fm-ai-card-title' }, '提问'),
      questions.map((question, index) => {
        const label = (question && (question.question || question.text || question.title)) || '问题 ' + (index + 1)
        const options = Array.isArray(question && question.options) ? question.options : []
        return h(
          'div',
          { key: index, className: 'fm-ai-question-item' },
          h('div', { className: 'fm-ai-question-label' }, label),
          options.length > 0
            ? h(
                'div',
                { className: 'fm-ai-card-options' },
                options.map((option, optionIndex) =>
                  h(
                    'button',
                    {
                      key: optionIndex,
                      type: 'button',
                      className: 'fm-dialog-btn',
                      disabled: !props.onAnswer,
                      onClick: () =>
                        props.onAnswer &&
                        props.onAnswer(row, { [question.id || index]: option.value || option.label || option }),
                    },
                    option.label || option.title || String(option),
                  ),
                ),
              )
            : null,
        )
      }),
    )
  }

  function renderPhaseRationaleBtn(props, ph) {
    if (typeof props.onShowPhaseRationale !== 'function' || !ph || !ph.phaseId) return null
    return h(
      'button',
      {
        type: 'button',
        className: 'fm-phase-icon-btn',
        'data-phase-action': 'rationale',
        title: '查看分块依据',
        'aria-label': '查看分块依据',
        onClick: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          const rect =
            event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
              ? event.currentTarget.getBoundingClientRect()
              : null
          props.onShowPhaseRationale({
            phase: ph,
            source: 'waterfall',
            x: rect ? rect.left - 240 : event ? event.clientX : 200,
            y: rect ? rect.bottom + 6 : event ? event.clientY : 160,
            anchorRect: rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null,
          })
        },
      },
      infoCircleSvg(h),
    )
  }

  function renderPhaseCapHead(ph, meta, collapsed, onToggle, props) {
    const userSet = Boolean(ph.boundaryLocked || ph.titleManual)
    return h(
      'div',
      {
        className: `fm-phase-cap is-start fm-ph-type-${meta.key}`,
        'data-phase-row': collapsed ? undefined : 'header',
        'data-phase-id': collapsed ? undefined : ph.phaseId || '',
        title: collapsed ? '点击展开本章全部轮次' : '点击收起本章',
        onClick: onToggle,
        onContextMenu: collapsed ? undefined : makePhaseCtxHandler(props, ph),
      },
      h(
        'div',
        { className: 'fm-ph-title-group' },
        h('span', { className: 'fm-phase-cap-title', title: ph.title18 || '' }, ph.title18 || '未命名阶段'),
        h('span', { className: `fm-ph-pill fm-ph-type-${meta.key}` }, meta.label),
        userSet ? renderUserPencilSvg() : null,
      ),
      renderPhaseRationaleBtn(props, ph),
    )
  }

  function makePhaseCtxHandler(props, ph) {
    if (typeof props.onPhaseContextMenu !== 'function' || !ph || !ph.phaseId) return undefined
    return (event) => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault()
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      props.onPhaseContextMenu({
        phase: ph,
        source: 'waterfall',
        x: event ? event.clientX : 160,
        y: event ? event.clientY : 160,
      })
    }
  }

  function PhaseHeaderRow(props) {
    const row = props.row || {}
    const ph = row.phase || {}
    const toggle = (event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      if (typeof props.onTogglePhaseCollapse === 'function')
        props.onTogglePhaseCollapse(ph.phaseId, { source: 'header' })
    }
    return renderPhaseCapHead(ph, phaseTypeMeta(ph.phaseType), false, toggle, props)
  }

  function PhaseFooterRow(props) {
    const row = props.row || {}
    const ph = row.phase || {}
    const meta = phaseTypeMeta(ph.phaseType)
    return h('div', {
      className: `fm-phase-endcap fm-ph-type-${meta.key}`,
      'data-phase-row': 'footer',
      'data-phase-id': ph.phaseId || '',
      'aria-hidden': 'true',
      onContextMenu: makePhaseCtxHandler(props, ph),
    })
  }

  function PhaseSeamRow(props) {
    const row = props.row || {}
    const ph = row.phase || null
    const fromMeta = phaseTypeMeta(row.phaseType)
    const toMeta = row.nextPhaseType ? phaseTypeMeta(row.nextPhaseType) : null
    const actionText = row.isLastClosed ? '释放回进行中' : '合并两章'
    const tip = row.isLastClosed ? '取消分割，释放回进行中（0 Token）' : '取消此处分割，合并相邻两章'
    return h(
      'div',
      {
        className: 'fm-phase-seam' + (row.boundaryLocked ? ' is-locked' : ''),
        'data-phase-row': 'seam',
        'data-cut-after-turn': String(row.cutAfterTurn || 0),
        onContextMenu: makePhaseCtxHandler(props, ph),
        style: {
          '--seam-from': `var(--fm-ph-${fromMeta.key}-bar)`,
          '--seam-to': toMeta ? `var(--fm-ph-${toMeta.key}-bar)` : `var(--fm-ph-${fromMeta.key}-bd)`,
        },
      },
      h('div', { className: 'fm-phase-seam-line', 'aria-hidden': 'true' }),
      typeof props.onPhaseUncut === 'function'
        ? h(
            'button',
            {
              type: 'button',
              className: 'fm-phase-div-unsplit',
              'data-phase-action': 'seam-unsplit',
              title: tip,
              'aria-label': tip,
              onClick: (event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                props.onPhaseUncut({ turn: Number(row.cutAfterTurn) || 0, seq: Number(row.cutAfterSeq) || 0 })
              },
            },
            renderScissorsSvg(12, false),
            h('span', null, actionText),
          )
        : null,
    )
  }

  function PhaseCollapsedRow(props) {
    const row = props.row || {}
    const ph = row.phase || {}
    const meta = phaseTypeMeta(ph.phaseType)
    const commits = Array.isArray(row.commits) ? row.commits.filter((c) => c && c.sha) : []
    const displayCommits =
      commits.length >= 2 && commits[0].sha.toLowerCase() !== commits[commits.length - 1].sha.toLowerCase()
        ? [
            {
              sha: `${commits[0].sha}..${commits[commits.length - 1].sha}`,
              fromCommit: commits[0].sha,
              toCommit: commits[commits.length - 1].sha,
              shortSha: `${commits[0].shortSha || commits[0].sha.slice(0, 7)}..${commits[commits.length - 1].shortSha || commits[commits.length - 1].sha.slice(0, 7)}`,
              subject: `本章汇总 ${commits.length} 次提交`,
              isRange: true,
            },
          ].concat(commits)
        : commits

    const expand = (event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      if (typeof props.onTogglePhaseCollapse === 'function')
        props.onTogglePhaseCollapse(ph.phaseId, { source: 'header' })
    }

    return h(
      'div',
      {
        className: `fm-phase-frame is-collapsed fm-ph-type-${meta.key}` + (row.isAlt ? ' is-bar-right' : ''),
        'data-phase-row': 'collapsed',
        'data-phase-id': ph.phaseId || '',
        onContextMenu: makePhaseCtxHandler(props, ph),
      },
      renderPhaseCapHead(ph, meta, true, expand, props),
      h(
        'div',
        { className: 'fm-phase-collapsed-body' },
        row.recap200 ? h('div', { className: 'fm-pcc-recap' }, row.recap200) : null,
        displayCommits.length > 0
          ? h(
              'div',
              { className: 'fm-changed fm-changed-commits-only' },
              renderCommitStrip(displayCommits, (c, event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                if (typeof props.onPreviewCommitDiff === 'function') {
                  props.onPreviewCommitDiff({
                    sessionId: props.sessionId || '',
                    seq: Number(row.endSeq) || 0,
                    turn: Number(row.endTurn) || 0,
                    commit: c.isRange ? c.toCommit : c.sha,
                    fromCommit: c.isRange ? c.fromCommit : '',
                    toCommit: c.isRange ? c.toCommit : '',
                    shortSha: c.shortSha,
                    subject: c.subject,
                    cwd: props.cwd || '',
                  })
                }
              }),
            )
          : null,
        h(
          'div',
          {
            className: 'fm-pcc-expand-row',
            role: 'button',
            tabIndex: 0,
            'data-phase-action': 'expand-all',
            title: '点击展开本章全部轮次',
            onClick: expand,
            onKeyDown: (event) => {
              if (event && (event.key === 'Enter' || event.key === ' ')) {
                event.preventDefault()
                expand(event)
              }
            },
          },
          (() => {
            const count = Number(row.turnCount)
            const expandLabel = Number.isFinite(count) && count > 0 ? `共 ${count} 轮` : '展开本章'
            return h('span', null, expandLabel)
          })(),
        ),
      ),
    )
  }

  function PhaseInlineConfirmRow(props) {
    const confirm = (props.row && props.row.confirm) || {}
    const affected = Array.isArray(confirm.affectedPhases) ? confirm.affectedPhases : []
    const titles = confirm.titles && typeof confirm.titles === 'object' ? confirm.titles : {}
    const heading =
      confirm.mode === 'merge-closed'
        ? `取消 #${confirm.afterTurn} 后分割 · 合并相邻章节`
        : confirm.mode === 'close-tail'
          ? `闭合末尾阶段（至 #${confirm.afterTurn}）`
          : confirm.mode === 'split-ongoing'
            ? `在 #${confirm.afterTurn} 后切分（仅闭合上半段，后续保持进行中）`
            : `在 #${confirm.afterTurn} 后切分章节`
    return h(
      'div',
      { className: 'fm-inline-confirm', 'data-phase-row': 'confirm' },
      h(
        'div',
        { className: 'fm-inline-confirm-head' },
        h('span', null, heading),
        confirm.busy ? h('span', { className: 'fm-inline-confirm-busy' }, '正在生成概括…') : null,
      ),
      affected.length > 0
        ? h(
            'div',
            { className: 'fm-inline-confirm-fields' },
            affected.map((ph) =>
              h(
                'div',
                { key: ph.phaseId, className: 'fm-inline-field' },
                h('span', { className: 'fm-inline-field-lbl' }, `#${ph.startTurn}–#${ph.endTurn}`),
                h('input', {
                  type: 'text',
                  className: 'fm-ed-title-input',
                  'data-inline-title-id': ph.phaseId,
                  value: titles[ph.phaseId] !== undefined ? titles[ph.phaseId] : ph.title18 || '',
                  placeholder: '留空由 AI 生成，或输入自定义标题…',
                  disabled: Boolean(confirm.busy),
                  onChange: (event) => {
                    if (typeof props.onUpdateInlineTitle === 'function') {
                      props.onUpdateInlineTitle(ph.phaseId, event && event.target ? event.target.value : '')
                    }
                  },
                }),
              ),
            ),
          )
        : null,
      confirm.error ? h('div', { className: 'fm-inline-confirm-err' }, String(confirm.error)) : null,
      h(
        'div',
        { className: 'fm-inline-confirm-acts' },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-phase-btn',
            'data-phase-action': 'inline-cancel',
            disabled: Boolean(confirm.busy),
            onClick: () => typeof props.onCancelInlinePhase === 'function' && props.onCancelInlinePhase(),
          },
          '撤销',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-phase-btn is-edit-confirm',
            'data-phase-action': 'inline-confirm',
            disabled: Boolean(confirm.busy),
            onClick: () => typeof props.onConfirmInlinePhase === 'function' && props.onConfirmInlinePhase(),
          },
          confirm.busy ? '生成中…' : '✓ 确认生成',
        ),
      ),
    )
  }

  function ConversationRowView(props) {
    const row = props.row
    if (row.kind === 'phase-header') return h(PhaseHeaderRow, props)
    if (row.kind === 'phase-footer') return h(PhaseFooterRow, props)
    if (row.kind === 'phase-seam') return h(PhaseSeamRow, props)
    if (row.kind === 'phase-collapsed') return h(PhaseCollapsedRow, props)
    if (row.kind === 'phase-confirm') return h(PhaseInlineConfirmRow, props)
    if (row.kind === 'turn-process') return h(TurnProcessRow, props)
    if (row.kind === 'turn-trigger') return h(TurnTriggerRow, props)
    if (row.kind === 'context') return h(ContextInjectionRow, props)
    if (row.kind === 'pending') return h(PendingRow, props)
    if (row.kind === 'approval') return h(ApprovalRow, props)
    if (row.kind === 'question') return h(QuestionRow, props)
    if (row.kind === 'tool-group') return h(ToolGroupRow, props)
    if (row.kind === 'process') return h(ProcessRow, props)
    if (row.kind === 'tool') return h(ToolRow, props)
    if (row.kind === 'turn-tail') return h(TurnTailRow, props)
    if (row.kind === 'user') {
      const attachments = Array.isArray(row.attachments) ? row.attachments : []
      const compactImages = Array.isArray(props.compactImages) ? props.compactImages : []
      const rawText = String(row.text || '')
      const hasText = Boolean(rawText)
      const userCompactSummary =
        props.compactSummary && typeof props.compactSummary === 'object' && props.compactSummary.summary200
          ? props.compactSummary
          : null
      const userCompactParagraphs = userCompactSummary
        ? String(userCompactSummary.summary200)
            .split(/\n\s*\n+/)
            .map((p) => p.trim())
            .filter(Boolean)
        : null
      const userCompactLoading = Boolean(!userCompactSummary && props.compactLoading)
      const userFolded = Boolean(!userCompactSummary && !userCompactLoading && props.userFolded && hasText)
      const userCanFold = Boolean(props.userCanFold && hasText)
      const userTotalChars = Number(props.userTotalChars) || (hasText ? Array.from(rawText).length : 0)
      const previewText =
        typeof props.userPreviewText === 'string' && props.userPreviewText
          ? props.userPreviewText
          : Array.from(rawText).slice(0, 300).join('').replace(/\s+$/u, '') + '…'
      const moveImagesBelowCompact = Boolean(userCompactSummary && compactImages.length > 0)
      const topAttachments = moveImagesBelowCompact
        ? attachments.filter((item) => item && item.type !== 'image')
        : attachments
      const compactImagesFlag = topAttachments.length > 1
      const dblClickEnabled = props.doubleClickCompactEnabled !== false
      const userPreferCompact = Boolean(
        props.userPreferCompact === true || (props.compactState && props.compactState.hasCache === true),
      )
      const canUserCollapse = Boolean(
        !props.pureFloatMode &&
        userCanFold &&
        (typeof props.onToggleCompact === 'function' || typeof props.onToggleUserFold === 'function'),
      )
      const userCollapseLabel =
        userPreferCompact && typeof props.onToggleCompact === 'function' ? '精简为摘要' : '收起长消息'
      const collapseUserOriginal = (clientY, trigger) => {
        if (userPreferCompact && typeof props.onToggleCompact === 'function') {
          props.onToggleCompact({
            seq: row.seq,
            rowKey: row.key,
            text: rawText,
            role: 'user',
            clientY,
            trigger,
          })
          return
        }
        if (typeof props.onToggleUserFold === 'function') {
          props.onToggleUserFold({ seq: row.seq, rowKey: row.key, folded: true, clientY, trigger })
          return
        }
        if (typeof props.onToggleCompact === 'function') {
          props.onToggleCompact({
            seq: row.seq,
            rowKey: row.key,
            text: rawText,
            role: 'user',
            clientY,
            trigger,
          })
        }
      }
      const expandUserOriginal = () => {
        if (typeof props.onToggleCompact === 'function') {
          props.onToggleCompact({ seq: row.seq, rowKey: row.key, text: rawText, role: 'user', expandOnly: true })
        }
      }

      let bubbleEl = null
      if (userCompactSummary && userCompactParagraphs && userCompactParagraphs.length > 0) {
        const summaryCopyText = String(userCompactSummary.summary200 || '')
        bubbleEl = h(
          'div',
          {
            className: 'fm-ai-bubble fm-ai-user-compact-bubble',
            'data-user-compact': '1',
            'data-dblclick-expand': dblClickEnabled ? '1' : undefined,
            tabIndex: 0,
            'aria-label': dblClickEnabled
              ? '精简用户消息，双击或按 Enter 展开原文'
              : '精简用户消息，按 Enter 或右键展开原文',
            onDoubleClick: (event) => handleExpandBubbleDoubleClick(event, expandUserOriginal, dblClickEnabled),
            onKeyDown: (event) => handleExpandBubbleKeyDown(event, expandUserOriginal),
            onContextMenu: (event) =>
              handleCompactBubbleContextMenu(event, {
                summaryText: summaryCopyText,
                fullText: rawText,
                mode: 'compact',
                onExpand: expandUserOriginal,
                onExpandAllCompact: props.onExpandAllCompact,
                onCollapseAllCompact: props.onCollapseAllCompact,
                doubleClickEnabled: dblClickEnabled,
                onToggleDoubleClickPref: props.onToggleDoubleClickCompact,
              }),
          },
          h(
            'div',
            { className: 'fm-ai-compact-body' },
            userCompactParagraphs.map((para, idx) => h('p', { key: 'ucp-' + idx, className: 'fm-ai-compact-p' }, para)),
          ),
          dblClickEnabled
            ? h(
                'span',
                {
                  className: 'fm-ai-dblclick-tip',
                  role: 'tooltip',
                  'aria-hidden': 'true',
                  'data-dblclick-tip': '1',
                },
                '双击展开原文',
              )
            : null,
        )
      } else if (userCompactLoading) {
        bubbleEl = h(
          'div',
          {
            className: 'fm-ai-bubble fm-ai-user-loading-bubble',
            'data-user-compact-loading': '1',
          },
          h(
            'div',
            { className: 'fm-ai-compact-loading', role: 'status', 'aria-live': 'polite' },
            h('span', { className: 'fm-ai-compact-spinner-ring', 'aria-hidden': 'true' }),
            h('span', { className: 'fm-ai-compact-loading-text' }, '正在精简消息…'),
            typeof props.onToggleCompact === 'function'
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-ai-compact-expand-hint',
                    onClick: expandUserOriginal,
                  },
                  '查看原文',
                )
              : null,
          ),
        )
      } else if (userFolded) {
        const expandUserFold = () => {
          if (typeof props.onToggleUserFold === 'function') {
            props.onToggleUserFold({ seq: row.seq, rowKey: row.key, folded: false })
          }
        }
        bubbleEl = h(
          'div',
          {
            className: 'fm-ai-bubble fm-ai-user-folded-bubble',
            'data-user-folded': '1',
            'data-user-total-chars': String(userTotalChars),
            'data-dblclick-expand': dblClickEnabled ? '1' : undefined,
            tabIndex: 0,
            'aria-label': dblClickEnabled
              ? `已折叠用户消息（共 ${userTotalChars} 字），双击或按 Enter 展开原文`
              : `已折叠用户消息（共 ${userTotalChars} 字），按 Enter 或右键展开原文`,
            onDoubleClick: (event) => handleExpandBubbleDoubleClick(event, expandUserFold, dblClickEnabled),
            onKeyDown: (event) => handleExpandBubbleKeyDown(event, expandUserFold),
            onContextMenu: (event) =>
              handleCompactBubbleContextMenu(event, {
                summaryText: previewText,
                fullText: rawText,
                mode: 'folded',
                onExpand: expandUserFold,
                onExpandAllCompact: props.onExpandAllCompact,
                onCollapseAllCompact: props.onCollapseAllCompact,
                doubleClickEnabled: dblClickEnabled,
                onToggleDoubleClickPref: props.onToggleDoubleClickCompact,
              }),
          },
          h('div', { className: 'fm-ai-user-folded-text' }, previewText),
          dblClickEnabled
            ? h(
                'span',
                {
                  className: 'fm-ai-dblclick-tip',
                  role: 'tooltip',
                  'aria-hidden': 'true',
                  'data-dblclick-tip': '1',
                },
                '双击展开原文',
              )
            : null,
        )
      } else if (hasText || attachments.length === 0) {
        bubbleEl = h(
          'div',
          {
            className: 'fm-ai-bubble',
            'data-dblclick-collapse': canUserCollapse && dblClickEnabled ? '1' : undefined,
            onDoubleClick:
              canUserCollapse && dblClickEnabled
                ? (event) =>
                    handleCollapseDoubleClick(
                      event,
                      (clientY) => collapseUserOriginal(clientY, 'dblclick'),
                      dblClickEnabled,
                    )
                : undefined,
            onContextMenu:
              canUserCollapse || props.onExpandAllCompact || props.onCollapseAllCompact
                ? (event) =>
                    handleExpandedMessageContextMenu(event, {
                      fullText: rawText,
                      mode: 'expanded',
                      collapseLabel: canUserCollapse ? userCollapseLabel : undefined,
                      onCollapse: canUserCollapse ? (clientY) => collapseUserOriginal(clientY, 'context-menu') : null,
                      onExpandAllCompact: props.onExpandAllCompact,
                      onCollapseAllCompact: props.onCollapseAllCompact,
                      doubleClickEnabled: dblClickEnabled,
                      onToggleDoubleClickPref: props.onToggleDoubleClickCompact,
                    })
                : undefined,
          },
          row.text,
        )
      }

      return h(
        'div',
        { className: 'fm-ai-row fm-ai-user' },
        topAttachments.length > 0
          ? h(
              'div',
              { className: 'fm-ai-user-attachments', 'data-message-attachments': '' },
              topAttachments.map((item, idx) => {
                if (item.type === 'image' && item.attachment) {
                  return h(MessageImageGallery, {
                    key: 'uimg:' + idx,
                    sessionId: props.sessionId,
                    images: [item.attachment],
                    align: 'end',
                    compact: compactImagesFlag,
                  })
                }
                if (item.type === 'file' && item.attachment) {
                  const ref = item.attachment
                  const ext = fileExtOf(ref.name || '', primitives.fileExtension)
                    .toUpperCase()
                    .slice(0, 8)
                  const sizeText = ref.bytes ? Math.max(1, Math.round(ref.bytes / 1024)) + ' KB' : ''
                  return h(
                    'span',
                    { key: 'ufile:' + idx, className: 'fm-ai-user-file-card', title: ref.name || '文件' },
                    primitives.FileTypeIcon
                      ? h(primitives.FileTypeIcon, { path: ref.name || 'file', size: 18 })
                      : h('span', { className: 'fm-delivered-icon-badge' }, (ext || 'FILE').slice(0, 4)),
                    h(
                      'span',
                      { className: 'fm-ai-user-file-info' },
                      h('span', { className: 'fm-ai-user-file-name' }, ref.name || '附件'),
                      ext || sizeText
                        ? h('span', { className: 'fm-ai-user-file-meta' }, [ext, sizeText].filter(Boolean).join(' '))
                        : null,
                    ),
                  )
                }
                return null
              }),
            )
          : null,
        bubbleEl,
        moveImagesBelowCompact
          ? h(CompactImageStrip, {
              images: compactImages,
              sessionId: props.sessionId,
              cwd: props.cwd,
              align: 'end',
              onExpandOriginal: expandUserOriginal,
            })
          : null,
        h(
          'div',
          { className: 'fm-ai-meta fm-ai-icon-actions', 'data-clock': 'start' },
          rowTime(row) ? h('span', { className: 'fm-ai-time-start' }, rowTime(row)) : null,
          hasText ? h(CopyActionButton, { text: row.text }) : null,
        ),
      )
    }
    if (row.kind === 'notice') {
      return h(NoticeRow, { row })
    }
    if (row.kind === 'change') {
      return h('div', { className: 'fm-ai-row fm-ai-notice' }, row.text || '文件变更')
    }
    if (row.kind === 'artifact') {
      return h('div', { className: 'fm-ai-row fm-ai-notice' }, row.text || row.title || '产物')
    }
    const blocks = row.blocks || []
    const visibleBlocks = blocks.filter((block) => {
      if (!block) return false
      if (block.type === 'text') return Boolean(String(block.text || ''))
      if (block.type === 'reasoning') return Boolean(String(block.text || ''))
      return block.type === 'image' || block.type === 'file'
    })
    const hasAnswerBody = visibleBlocks.some((block) => block.type !== 'reasoning')
    const showMeta = props.showMeta !== false && hasAnswerBody
    // Assistant rows that carry only `tool-call` blocks render zero content;
    // omit the empty wrapper so ProcessRow keeps its tight 4px row rhythm.
    if (visibleBlocks.length === 0 && !showMeta) return null
    const fileLinkHandler = props.onPreviewFile || props.onOpenFile
    const compactSummary =
      props.compactSummary && typeof props.compactSummary === 'object' && props.compactSummary.summary200
        ? props.compactSummary
        : null
    const compactParagraphs = compactSummary
      ? String(compactSummary.summary200)
          .split(/\n\s*\n+/)
          .map((p) => p.trim())
          .filter(Boolean)
      : null
    const dblClickEnabled = props.doubleClickCompactEnabled !== false
    const renderedBlocks = []
    if (compactSummary && compactParagraphs && compactParagraphs.length > 0) {
      const expandAssistantOriginal = () => {
        if (typeof props.onToggleCompact === 'function') {
          props.onToggleCompact({
            seq: compactSummary.seq || row.seq,
            turn: compactSummary.turn || row.turn || 0,
            text: rowText(row),
            singleAssistantBlock: true,
            anchorKey: row.key,
            expandOnly: true,
          })
        }
      }
      const assistantCompactImages = Array.isArray(props.compactImages) ? props.compactImages : []
      const assistantSummaryCopy = String(compactSummary.summary200 || '')
      const assistantFullCopy =
        typeof compactSummary.fullText === 'string' && compactSummary.fullText ? compactSummary.fullText : rowText(row)
      renderedBlocks.push(
        h(
          'div',
          {
            key: 'compact-bubble',
            className: 'fm-ai-compact-bubble',
            'data-fm-compact-bubble': '1',
            'data-dblclick-expand': dblClickEnabled ? '1' : undefined,
            tabIndex: 0,
            'aria-label': dblClickEnabled ? '精简回复，双击或按 Enter 展开原文' : '精简回复，按 Enter 或右键展开原文',
            onDoubleClick: (event) => handleExpandBubbleDoubleClick(event, expandAssistantOriginal, dblClickEnabled),
            onKeyDown: (event) => handleExpandBubbleKeyDown(event, expandAssistantOriginal),
            onContextMenu: (event) =>
              handleCompactBubbleContextMenu(event, {
                summaryText: assistantSummaryCopy,
                fullText: assistantFullCopy,
                mode: 'compact',
                onExpand: expandAssistantOriginal,
                onExpandAllCompact: props.onExpandAllCompact,
                onCollapseAllCompact: props.onCollapseAllCompact,
                doubleClickEnabled: dblClickEnabled,
                onToggleDoubleClickPref: props.onToggleDoubleClickCompact,
              }),
          },
          h(
            'div',
            { className: 'fm-ai-compact-body' },
            compactParagraphs.map((para, pIdx) =>
              h('p', { key: 'cp-' + pIdx, className: pIdx === 0 ? 'fm-ai-compact-lead' : 'fm-ai-compact-para' }, para),
            ),
          ),
          dblClickEnabled
            ? h(
                'span',
                {
                  className: 'fm-ai-dblclick-tip',
                  role: 'tooltip',
                  'aria-hidden': 'true',
                  'data-dblclick-tip': '1',
                },
                '双击展开原文',
              )
            : null,
        ),
      )
      if (assistantCompactImages.length > 0) {
        renderedBlocks.push(
          h(CompactImageStrip, {
            key: 'compact-images',
            images: assistantCompactImages,
            sessionId: props.sessionId,
            cwd: props.cwd,
            align: 'start',
            onExpandOriginal: expandAssistantOriginal,
          }),
        )
      }
    } else if (props.compactLoading) {
      renderedBlocks.push(
        h(
          'div',
          {
            key: 'compact-spinner',
            className: 'fm-ai-compact-spinner',
            role: 'status',
            'aria-live': 'polite',
            'data-fm-compact-loading': '1',
          },
          h('span', { className: 'fm-ai-compact-spinner-ring', 'aria-hidden': 'true' }),
          h('span', { className: 'fm-ai-compact-spinner-label' }, '正在精简这条回复…'),
          typeof props.onToggleCompact === 'function'
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-ai-compact-expand-hint',
                  onClick: () => {
                    const loadingMeta =
                      props.compactLoading && typeof props.compactLoading === 'object' ? props.compactLoading : null
                    props.onToggleCompact({
                      seq: (loadingMeta && loadingMeta.seq) || row.seq,
                      turn: (loadingMeta && loadingMeta.turn) || row.turn || 0,
                      text: rowText(row),
                      singleAssistantBlock: true,
                      anchorKey: row.key,
                      expandOnly: true,
                    })
                  },
                },
                '查看原文',
              )
            : null,
        ),
      )
    } else {
      for (let index = 0; index < blocks.length; index += 1) {
        const block = blocks[index]
        if (!block) continue
        if (block.type === 'text' && String(block.text || '')) {
          renderedBlocks.push(
            h(
              'div',
              { key: index, className: 'fm-ai-md' },
              renderMarkdown(block.text, {
                sessionId: props.sessionId,
                messageId: row.key,
                blockIndex: index,
                cwd: props.cwd,
                onOpenFile: fileLinkHandler,
                resolveFileMention: props.resolveFileMention,
              }),
            ),
          )
        } else if (block.type === 'reasoning' && String(block.text || '')) {
          const hasReasoningOpen = typeof props.reasoningOpen === 'boolean'
          renderedBlocks.push(
            h(ReasoningBlock, {
              key: index,
              block,
              sessionId: props.sessionId,
              messageId: row.key,
              blockIndex: index,
              running: false,
              controlledOpen: hasReasoningOpen ? props.reasoningOpen : undefined,
              onUserOpenChange:
                typeof props.onReasoningOpenChange === 'function'
                  ? (next) => props.onReasoningOpenChange(row.key, row.turn || 0, next)
                  : undefined,
            }),
          )
        } else if (block.type === 'image') {
          // Group consecutive image blocks into one native gallery (AssistantMarkdown parity).
          const start = index
          const group = []
          if (block.attachment) group.push(block.attachment)
          while (index + 1 < blocks.length && blocks[index + 1] && blocks[index + 1].type === 'image') {
            index += 1
            if (blocks[index].attachment) group.push(blocks[index].attachment)
          }
          if (group.length > 0) {
            renderedBlocks.push(
              h(
                'div',
                { key: start, className: 'fm-ai-img-wrap' },
                h(MessageImageGallery, { sessionId: props.sessionId, images: group, align: 'start' }),
              ),
            )
          }
        } else if (block.type === 'file') {
          const ref = block.attachment || {}
          const size = ref.bytes ? ' · ' + Math.max(1, Math.round(ref.bytes / 1024)) + ' KB' : ''
          renderedBlocks.push(h('div', { key: index, className: 'fm-ai-file' }, '📄 ' + (ref.name || '附件') + size))
        }
      }
    }
    const rowCopyText = rowText(row)
    const assistantCompactTarget =
      !compactSummary && !props.compactLoading && !props.pureFloatMode && typeof props.onToggleCompact === 'function'
        ? props.compactTarget && props.compactTarget.text
          ? props.compactTarget
          : rowCopyText
            ? {
                seq: row.seq,
                turn: row.turn || 0,
                text: rowCopyText,
                singleAssistantBlock: true,
                anchorKey: row.key,
                firstMemberKey: row.key,
                canDoubleClickCollapse:
                  Boolean(props.compactState && props.compactState.hasCache) ||
                  rowCopyText.length > AUTO_COMPRESS_MIN_CHARS,
              }
            : null
        : null
    const canAssistantCollapse = Boolean(assistantCompactTarget && assistantCompactTarget.text && hasAnswerBody)
    const canAssistantDblClick = Boolean(
      canAssistantCollapse && dblClickEnabled && assistantCompactTarget.canDoubleClickCollapse !== false,
    )
    const collapseAssistantOriginal = (clientY, trigger) => {
      if (!assistantCompactTarget || typeof props.onToggleCompact !== 'function') return
      props.onToggleCompact({
        seq: assistantCompactTarget.seq,
        turn: assistantCompactTarget.turn || 0,
        text: assistantCompactTarget.text,
        singleAssistantBlock: assistantCompactTarget.singleAssistantBlock === true,
        anchorKey: assistantCompactTarget.anchorKey || row.key,
        firstMemberKey: assistantCompactTarget.firstMemberKey || assistantCompactTarget.anchorKey || row.key,
        clientY,
        trigger,
      })
    }
    return h(
      'div',
      {
        className:
          'fm-ai-row fm-ai-assistant' +
          (compactSummary ? ' is-compact' : props.compactLoading ? ' is-compact-loading' : ''),
        'data-dblclick-collapse': canAssistantDblClick ? '1' : undefined,
        onDoubleClick: canAssistantDblClick
          ? (event) =>
              handleCollapseDoubleClick(
                event,
                (clientY) => collapseAssistantOriginal(clientY, 'dblclick'),
                dblClickEnabled,
              )
          : undefined,
        onContextMenu:
          canAssistantCollapse || props.onExpandAllCompact || props.onCollapseAllCompact
            ? (event) =>
                handleExpandedMessageContextMenu(event, {
                  fullText: (assistantCompactTarget && assistantCompactTarget.text) || rowCopyText,
                  mode: 'expanded',
                  collapseLabel: canAssistantCollapse ? '精简为摘要' : undefined,
                  onCollapse: canAssistantCollapse
                    ? (clientY) => collapseAssistantOriginal(clientY, 'context-menu')
                    : null,
                  onExpandAllCompact: props.onExpandAllCompact,
                  onCollapseAllCompact: props.onCollapseAllCompact,
                  doubleClickEnabled: dblClickEnabled,
                  onToggleDoubleClickPref: props.onToggleDoubleClickCompact,
                })
            : undefined,
      },
      renderedBlocks,
      showMeta
        ? h(
            'div',
            { className: 'fm-ai-meta fm-ai-icon-actions', 'data-clock': 'end' },
            props.pureFloatMode
              ? [
                  rowCopyText && typeof props.onBringToMain === 'function'
                    ? h(BringToMainActionButton, {
                        key: 'bring-main',
                        text: rowCopyText,
                        onBringToMain: props.onBringToMain,
                      })
                    : null,
                  rowCopyText ? h(CopyActionButton, { key: 'copy', text: rowCopyText }) : null,
                ]
              : [
                  props.phaseChaptersEnabled === true &&
                  Number(row.turn) > 0 &&
                  (props.isPhaseCut ? typeof props.onPhaseUncut === 'function' : typeof props.onPhaseCut === 'function')
                    ? h(PhaseCutActionButton, {
                        key: 'phase-cut',
                        isCut: props.isPhaseCut === true,
                        onCut: () => props.onPhaseCut({ turn: Number(row.turn) || 0, seq: Number(row.seq) || 0 }),
                        onUncut: () => props.onPhaseUncut({ turn: Number(row.turn) || 0, seq: Number(row.seq) || 0 }),
                      })
                    : null,
                  rowCopyText && typeof props.onSidechat === 'function'
                    ? h(SidechatActionButton, {
                        key: 'sidechat',
                        onSidechat: (anchorRect) =>
                          props.onSidechat({
                            seq: row.seq || 0,
                            turn: row.turn || 0,
                            anchorRect,
                          }),
                      })
                    : null,
                  rowCopyText ? h(CopyActionButton, { key: 'copy', text: rowCopyText }) : null,
                  props.onFork && row.seq
                    ? h(
                        'button',
                        {
                          key: 'fork',
                          type: 'button',
                          className: 'fm-ai-icon-action',
                          'data-ai-action': 'fork',
                          'aria-label': '在新对话中分支',
                          title: '在新对话中分支',
                          onClick: () => props.onFork(row.seq),
                        },
                        primitives.renderIcon('branch-outline', 15),
                      )
                    : null,
                ],
            rowUsage(row, props.turnTokens) || rowTime(row)
              ? h(
                  'span',
                  { className: 'fm-ai-end-info' },
                  rowUsage(row, props.turnTokens)
                    ? h('span', { className: 'fm-ai-usage' }, rowUsage(row, props.turnTokens))
                    : null,
                  rowTime(row) ? h('span', { className: 'fm-ai-time-end' }, rowTime(row)) : null,
                )
              : null,
          )
        : null,
    )
  }

  const ConversationRow =
    typeof React.memo === 'function' ? React.memo(ConversationRowView, sameConversationRowProps) : ConversationRowView

  return {
    ConversationRow,
    ContextInjectionRow,
    ChangedFilesCard,
    PresentedFileCard,
    PresentedFilesSection,
    Disclosure,
    GroupBody,
    ImageAttachment,
    MessageImageGallery,
    NoticeRow,
    ProcessRow,
    ReasoningBlock,
    RunningTail,
    ToolGroupRow,
    ToolDetailsView,
    ToolRow,
    TurnProcessRow,
    TurnTailRow,
    TurnTriggerRow,
    TurnUsagePill,
    primitives,
    renderMarkdown,
  }
}

/**
 * Pure Wave 1.5 video-editor boundary state machine & open-tail helpers.
 * Layer 2 (ai): zero DOM references, zero module-level mutable state.
 */

export const PHASE_TYPES = Object.freeze({
  design: Object.freeze({ key: 'design', label: '设计' }),
  implement: Object.freeze({ key: 'implement', label: '实现' }),
  debug: Object.freeze({ key: 'debug', label: '排查' }),
  polish: Object.freeze({ key: 'polish', label: '优化' }),
  research: Object.freeze({ key: 'research', label: '调研' }),
  discuss: Object.freeze({ key: 'discuss', label: '讨论' }),
})

export const PHASE_STATUS_LABELS = Object.freeze({
  done: '已完成',
  active: '进行中',
  pivoted: '已转向',
})

export function isPrimaryDisplayTurn(t) {
  if (!t || typeof t !== 'object') return false
  if (t.displayBadgeKind) return t.displayBadgeKind === 'turn'
  return Number(t.turn) > 0
}

export function countPrimaryDisplayTurns(list) {
  let count = 0
  for (const t of Array.isArray(list) ? list : []) {
    if (isPrimaryDisplayTurn(t)) count += 1
  }
  return count
}

export function phaseMatchesTurn(ph, t) {
  if (!ph || !t) return false
  const ps = Number(ph.startSeq) || 0
  const pe = Number(ph.endSeq) || 0
  const ts = Number(t.seq || t.startSeq) || 0
  if (ps > 0 && pe >= ps && ts > 0) return ts >= ps && ts <= pe
  return t.turn >= ph.startTurn && t.turn <= ph.endTurn
}

export function countPhasePrimaryTurns(ph, turns) {
  if (!ph || !Array.isArray(turns) || turns.length === 0) return 0
  let count = 0
  for (const t of turns) {
    if (phaseMatchesTurn(ph, t) && isPrimaryDisplayTurn(t)) count += 1
  }
  return count
}

/**
 * Deterministic Markdown cleaning & 22-char truncation for uncompressed turns
 * so Timeline works instantaneously at 0 Token without background compression.
 */
export function truncateRawTo22(rawText) {
  const clean = String(rawText == null ? '' : rawText)
    .replace(/\r\n?/g, '\n')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[#>*\-\d.\s]+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(clean)
  if (chars.length === 0) return '（无正文结论）'
  return chars.length <= 22 ? clean : chars.slice(0, 22).join('') + '…'
}

/**
 * Derive trailing unclosed "进行中" range on the client without persisting any
 * placeholder row in SQLite `session_phases`.
 */
export function getOpenTailRange(phases, loadedFromTurn, totalTurns) {
  const list = Array.isArray(phases) ? phases : []
  const minLoaded = Math.max(1, Math.floor(Number(loadedFromTurn) || 1))
  const maxTurn = Math.floor(Number(totalTurns) || 0)
  if (maxTurn < minLoaded) return null
  const lastClosedEnd = list.length > 0 ? Math.floor(Number(list[list.length - 1].endTurn) || 0) : 0
  const tailStart = list.length > 0 ? Math.max(minLoaded, lastClosedEnd + 1) : minLoaded
  if (tailStart > maxTurn) return null
  return {
    startTurn: tailStart,
    endTurn: maxTurn,
    count: maxTurn - tailStart + 1,
  }
}

function uniquePhaseId(existingPhases, baseId) {
  const used = new Set((Array.isArray(existingPhases) ? existingPhases : []).map((p) => p && p.phaseId).filter(Boolean))
  if (!used.has(baseId)) return baseId
  let n = 2
  while (used.has(`${baseId}-${n}`)) n += 1
  return `${baseId}-${n}`
}

function clonePhaseList(phases) {
  return (Array.isArray(phases) ? phases : []).map((p) => Object.assign({}, p))
}

function reindexPhases(list) {
  return list.map((p, idx) => Object.assign({}, p, { ordinal: idx + 1 }))
}

export function createPhaseEditDraft(phases) {
  return {
    phases: reindexPhases(clonePhaseList(phases).map((p) => Object.assign({}, p, { affected: Boolean(p.affected) }))),
    dirtyCuts: false,
    dirtyTitles: false,
  }
}

export function splitDraftAfter(draft, afterTurn) {
  if (!draft || !Array.isArray(draft.phases)) return null
  const cut = Math.floor(Number(afterTurn) || 0)
  const idx = draft.phases.findIndex(
    (p) => p.loaded !== false && p.inherited !== true && cut >= p.startTurn && cut < p.endTurn,
  )
  if (idx < 0) return null
  const src = draft.phases[idx]
  const next = clonePhaseList(draft.phases)
  const upper = Object.assign({}, src, {
    endTurn: cut,
    endSeq: cut * 10,
    title18: src.titleManual ? src.title18 : '',
    status: 'done',
    frozen: true,
    boundaryLocked: true,
    affected: true,
  })
  const lower = Object.assign({}, src, {
    phaseId: uniquePhaseId(next, `ph-split-${cut}-${src.endTurn}`),
    startTurn: cut + 1,
    endTurn: src.endTurn,
    startSeq: (cut + 1) * 10,
    endSeq: src.endSeq || src.endTurn * 10,
    title18: '',
    titleManual: false,
    status: 'done',
    oneLine36: '待确认后由 AI 生成本阶段结果',
    recap200: '',
    frozen: true,
    boundaryLocked: true,
    affected: true,
  })
  next.splice(idx, 1, upper, lower)
  return {
    phases: reindexPhases(next),
    dirtyCuts: true,
    dirtyTitles: Boolean(draft.dirtyTitles),
  }
}

export function splitDraftOpenTail(draft, afterTurn, loadedFromTurn, totalTurns) {
  if (!draft || !Array.isArray(draft.phases)) return null
  const openTail = getOpenTailRange(draft.phases, loadedFromTurn, totalTurns)
  if (!openTail) return null
  const cut = Math.floor(Number(afterTurn) || 0)
  if (cut < openTail.startTurn || cut > openTail.endTurn) return null
  const next = clonePhaseList(draft.phases)
  next.push({
    phaseId: uniquePhaseId(next, `ph-tail-${openTail.startTurn}-${cut}`),
    ordinal: next.length + 1,
    startTurn: openTail.startTurn,
    endTurn: cut,
    startSeq: openTail.startTurn * 10,
    endSeq: cut * 10,
    phaseType: 'implement',
    title18: '',
    titleManual: false,
    status: 'done',
    oneLine36: '待确认后由 AI 生成本阶段结果',
    recap200: '',
    boundaryLocked: true,
    frozen: true,
    loaded: true,
    inherited: false,
    affected: true,
  })
  return {
    phases: reindexPhases(next),
    dirtyCuts: true,
    dirtyTitles: Boolean(draft.dirtyTitles),
  }
}

export function mergeDraftAt(draft, cutIdx) {
  if (!draft || !Array.isArray(draft.phases)) return null
  const idx = Math.floor(Number(cutIdx))
  if (idx < 0 || idx >= draft.phases.length - 1) return null
  const a = draft.phases[idx]
  const b = draft.phases[idx + 1]
  if (a.loaded === false || b.loaded === false || a.inherited === true || b.inherited === true) return null
  const next = clonePhaseList(draft.phases)
  const merged = Object.assign({}, a, {
    endTurn: b.endTurn,
    endSeq: b.endSeq || b.endTurn * 10,
    status: 'done',
    title18: '',
    titleManual: false,
    oneLine36: '两阶段已合并，确认后由 AI 重生成概括',
    recap200: '',
    boundaryLocked: true,
    frozen: true,
    affected: true,
  })
  next.splice(idx, 2, merged)
  return {
    phases: reindexPhases(next),
    dirtyCuts: true,
    dirtyTitles: Boolean(draft.dirtyTitles),
  }
}

export function releaseDraftLastClosed(draft) {
  if (!draft || !Array.isArray(draft.phases) || draft.phases.length === 0) return null
  const last = draft.phases[draft.phases.length - 1]
  // Guard: never release an unloaded earlier chapter (loaded === false) or inherited read-only chapter
  if (last.loaded === false || last.inherited === true) return null
  return {
    phases: reindexPhases(clonePhaseList(draft.phases.slice(0, -1))),
    dirtyCuts: true,
    dirtyTitles: Boolean(draft.dirtyTitles),
  }
}

export function moveDraftBoundary(draft, cutIdx, newEndTurn) {
  if (!draft || !Array.isArray(draft.phases)) return null
  const idx = Math.floor(Number(cutIdx))
  if (idx < 0 || idx >= draft.phases.length - 1) return null
  const a = draft.phases[idx]
  const b = draft.phases[idx + 1]
  if (a.loaded === false || b.loaded === false || a.inherited === true || b.inherited === true) return null
  const target = Math.floor(Number(newEndTurn))
  if (!Number.isFinite(target) || target === a.endTurn) return null
  if (target < a.startTurn || target >= b.endTurn) {
    return mergeDraftAt(draft, idx)
  }
  const next = clonePhaseList(draft.phases)
  next[idx] = Object.assign({}, a, {
    endTurn: target,
    endSeq: target * 10,
    title18: a.titleManual ? a.title18 : '',
    boundaryLocked: true,
    frozen: true,
    affected: true,
  })
  next[idx + 1] = Object.assign({}, b, {
    startTurn: target + 1,
    startSeq: (target + 1) * 10,
    title18: b.titleManual ? b.title18 : '',
    boundaryLocked: true,
    frozen: true,
    affected: true,
  })
  return {
    phases: reindexPhases(next),
    dirtyCuts: true,
    dirtyTitles: Boolean(draft.dirtyTitles),
  }
}

export function moveDraftLastClosedBoundary(draft, newEndTurn, totalTurns) {
  if (!draft || !Array.isArray(draft.phases) || draft.phases.length === 0) return null
  const lastIdx = draft.phases.length - 1
  const last = draft.phases[lastIdx]
  if (last.loaded === false || last.inherited === true) return null
  const target = Math.floor(Number(newEndTurn))
  if (!Number.isFinite(target) || target === last.endTurn) return null
  if (target < last.startTurn) {
    return releaseDraftLastClosed(draft)
  }
  const maxTurn = Math.max(last.startTurn, Math.floor(Number(totalTurns) || last.endTurn))
  const clamped = Math.min(maxTurn, target)
  if (clamped === last.endTurn) return null
  const next = clonePhaseList(draft.phases)
  next[lastIdx] = Object.assign({}, last, {
    endTurn: clamped,
    endSeq: clamped * 10,
    title18: last.titleManual ? last.title18 : '',
    status: 'done',
    boundaryLocked: true,
    frozen: true,
    affected: true,
  })
  return {
    phases: reindexPhases(next),
    dirtyCuts: true,
    dirtyTitles: Boolean(draft.dirtyTitles),
  }
}

export function setDraftTitle(draft, phaseId, rawTitle) {
  if (!draft || !Array.isArray(draft.phases)) return draft
  const pid = String(phaseId || '')
  const val = Array.from(String(rawTitle == null ? '' : rawTitle))
    .slice(0, 18)
    .join('')
  const trimmed = val.trim()
  const next = draft.phases.map((p) =>
    p.phaseId === pid ? Object.assign({}, p, { title18: val, titleManual: Boolean(trimmed) }) : p,
  )
  return {
    phases: next,
    dirtyCuts: Boolean(draft.dirtyCuts),
    dirtyTitles: true,
  }
}

export function buildEditCommitPlan(draft) {
  const list = draft && Array.isArray(draft.phases) ? draft.phases : []
  const clamp18 = (s) =>
    Array.from(String(s || '').trim())
      .slice(0, 18)
      .join('')
  const affectedSpans = list
    .filter((p) => p && p.affected === true)
    .map((p) => ({
      phaseId: p.phaseId,
      startTurn: p.startTurn,
      endTurn: p.endTurn,
      manualTitle: p.titleManual && clamp18(p.title18) ? clamp18(p.title18) : '',
    }))
  const needsAi = Boolean(draft && draft.dirtyCuts && affectedSpans.length > 0)
  return {
    needsAi,
    affectedSpans,
    phases: list.map((p) =>
      Object.assign({}, p, { title18: p.titleManual ? clamp18(p.title18) : p.title18, affected: false }),
    ),
  }
}

/**
 * Hydrate `startSeq` / `endSeq` of loaded phase entries from the current
 * canonical timeline turns without touching unloaded SQLite headers.
 */
export function hydratePhasesRealSeqs(phases, turns) {
  if (!Array.isArray(phases) || phases.length === 0) return Array.isArray(phases) ? [] : phases
  if (!Array.isArray(turns) || turns.length === 0) return phases
  const startByTurn = new Map()
  const endByTurn = new Map()
  for (const t of turns) {
    const tn = Number(t && t.turn) || 0
    if (tn <= 0) continue
    const ss = Number(t && (t.startSeq || t.seq)) || 0
    const es = Number(t && (t.endSeq || t.seq)) || 0
    if (ss > 0) startByTurn.set(tn, ss)
    if (es > 0) endByTurn.set(tn, es)
  }
  return phases.map((p) => {
    if (!p || p.loaded === false) return p
    const rs = startByTurn.get(Number(p.startTurn))
    const re = endByTurn.get(Number(p.endTurn))
    return rs || re ? Object.assign({}, p, { startSeq: rs || p.startSeq, endSeq: re || p.endSeq }) : p
  })
}

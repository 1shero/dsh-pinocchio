/**
 * Client-side card AI summary view model & preferences (M9.3-sum).
 *
 * Pure helpers plus bounded localStorage persistence (`disabled` workspace list
 * capped at 500 entries). No module-level mutable state.
 */

export const WORKSPACE_SUMMARY_PREFS_KEY = 'fm.workspace-manager.ai-summary.v1'
export const WORKSPACE_SUMMARY_DISABLED_LIMIT = 500
export const CARD_SUMMARY_MULTI_SELECT_CAP = 10
export const CARD_SUMMARY_SHORT_LIMIT = 200
export const CARD_SUMMARY_ORIGINAL_TRUNCATE_AT = 4000

export const CARD_SUMMARY_BADGES = Object.freeze({
  summary: '三',
  original: '....',
  pending: '正在概括...',
  failed: '原文 · ↺ 重试',
})

function normalizeIdList(input) {
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(input) ? input : []) {
    const id = String(raw == null ? '' : raw).trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  if (out.length > WORKSPACE_SUMMARY_DISABLED_LIMIT) {
    return out.slice(out.length - WORKSPACE_SUMMARY_DISABLED_LIMIT)
  }
  return out
}

/** Read the per-workspace AI-summary exclusion list from storage. */
export function loadDisabledSummaryWorkspaces(storage) {
  if (!storage || typeof storage.getItem !== 'function') return []
  try {
    const raw = storage.getItem(WORKSPACE_SUMMARY_PREFS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return []
    return normalizeIdList(parsed.disabled)
  } catch {
    return []
  }
}

/** Persist the per-workspace AI-summary exclusion list to storage. */
export function saveDisabledSummaryWorkspaces(storage, ids) {
  const normalized = normalizeIdList(ids)
  if (storage && typeof storage.setItem === 'function') {
    try {
      storage.setItem(WORKSPACE_SUMMARY_PREFS_KEY, JSON.stringify({ disabled: normalized }))
    } catch {
      /* Storage quota/sandbox errors must not break the card view. */
    }
  }
  return normalized
}

export function isSummaryDisabledForWorkspace(disabledIds, workspaceId) {
  const id = String(workspaceId == null ? '' : workspaceId).trim()
  if (!id || !Array.isArray(disabledIds)) return false
  return disabledIds.includes(id)
}

export function toggleSummaryDisabledForWorkspace(disabledIds, workspaceId) {
  const id = String(workspaceId == null ? '' : workspaceId).trim()
  const current = normalizeIdList(disabledIds)
  if (!id) return current
  if (current.includes(id)) return current.filter((item) => item !== id)
  return normalizeIdList(current.concat([id]))
}

/**
 * Stable answer identity for a card: used to reset manual mode overrides and
 * deduplicate auto-requests when a new assistant reply arrives.
 */
export function cardAnswerKey(row, assistantText) {
  const card = row && row.card && typeof row.card === 'object' ? row.card : null
  const metric = row && row.metric && typeof row.metric === 'object' ? row.metric : null
  const sessionId = (card && card.latestSessionId) || (metric && metric.latestSession && metric.latestSession.id) || ''
  const seq =
    card && Number.isFinite(card.latestAssistantSeq)
      ? card.latestAssistantSeq
      : metric && Number.isFinite(metric.latestAssistantSeq)
        ? metric.latestAssistantSeq
        : ''
  const text = String(assistantText == null ? '' : assistantText)
  return `${sessionId}|${seq}|${text.length}|${text.slice(0, 64)}|${text.slice(-32)}`
}

/**
 * Reconcile temporary per-card manual badge overrides:
 * - Clears an override when that card's selection state changes (selected <->
 *   unselected), restoring the default selection-driven toggle.
 * - Clears an override when the card receives a new assistant reply.
 */
export function reconcileManualOverrides(prevOverrides, prevSelectedIds, nextSelectedIds, answerKeyById) {
  const overrides = prevOverrides && typeof prevOverrides === 'object' ? prevOverrides : {}
  const keys = Object.keys(overrides)
  if (keys.length === 0) return overrides
  const prevSel = new Set(Array.isArray(prevSelectedIds) ? prevSelectedIds.map(String) : [])
  const nextSel = new Set(Array.isArray(nextSelectedIds) ? nextSelectedIds.map(String) : [])
  const answers = answerKeyById && typeof answerKeyById === 'object' ? answerKeyById : {}
  let changed = false
  const next = {}
  for (const id of keys) {
    const entry = overrides[id]
    if (!entry || (entry.mode !== 'summary' && entry.mode !== 'original')) {
      changed = true
      continue
    }
    const selectionChanged = prevSel.has(id) !== nextSel.has(id)
    const currentAnswer = Object.prototype.hasOwnProperty.call(answers, id) ? answers[id] : entry.answerKey
    const answerChanged = currentAnswer !== entry.answerKey
    if (selectionChanged || answerChanged) {
      changed = true
      continue
    }
    next[id] = entry
  }
  return changed ? next : overrides
}

/**
 * Resolve the exact rendering state for one card's AI cell and top-right badge.
 * Pure: no DOM, no storage, no RPC.
 */
export function resolveCardSummaryView(input) {
  const source = input && typeof input === 'object' ? input : {}
  const assistantKind = String(source.assistantKind || 'empty')
  const assistantText = String(source.assistantText == null ? '' : source.assistantText)
  const busy = source.busy === true
  const summaryEnabled = source.summaryEnabled !== false
  const workspaceDisabled = source.workspaceDisabled === true
  const isSelected = source.isSelected === true
  const selectedCount = Number.isFinite(Number(source.selectedCount)) ? Math.max(0, Number(source.selectedCount)) : 0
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

  // Never intervene during streaming, empty state, disabled state, or short replies (<=200 chars).
  if (busy || assistantKind !== 'assistant') return plainOriginal
  if (!summaryEnabled || workspaceDisabled) return plainOriginal
  if (summary && (summary.status === 'disabled' || summary.status === 'short')) return plainOriginal
  if (effectiveChars <= CARD_SUMMARY_SHORT_LIMIT) return plainOriginal

  const truncatedOriginal = effectiveChars > CARD_SUMMARY_ORIGINAL_TRUNCATE_AT
  const summaryStatus = summary && typeof summary.status === 'string' ? summary.status : 'idle'
  const summaryText = summary && typeof summary.text === 'string' ? summary.text.trim() : ''

  if (summaryStatus === 'ready' && summaryText) {
    const defaultMode = selectedCount <= CARD_SUMMARY_MULTI_SELECT_CAP && isSelected ? 'original' : 'summary'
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
      badgeTitle: '完整原文 · 点击切回 AI 概括',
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

  // `idle`: show original text without badge; ask Host on demand when visible.
  return {
    mode: 'original',
    showBadge: false,
    badgeKind: null,
    badgeText: '',
    badgeTitle: '',
    badgeClickable: false,
    bodyKind: 'original',
    text: assistantText,
    truncatedOriginal: false,
    needsAutoRequest: canRequest,
  }
}

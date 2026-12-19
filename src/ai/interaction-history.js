// Persistent AI permission / question interaction history (`src/ai/interaction-history.js`).
//
// Layer 2 (ai): zero module-level mutable state.
// Persists to the independent Host SQLite database (`notifications.db`) when
// `deps.rpc` is wired (with one-time automatic migration from legacy
// `localStorage`), falling back cleanly to `localStorage` in standalone unit tests.
// Respects `state.notificationSettings.storeAiInteractions`: turning it off
// stops writing new history records while preserving existing ones.

import { isCuaFirstUseQuestion, matchApprovalIntentQuestion, resolveLocalizedValue } from './interactive-card.js'

export const AI_HISTORY_STORAGE_KEY = 'dsh-file-manager.ai-interaction-history.v1'
export const MAX_AI_HISTORY_ITEMS = 200

const CUA_OUTCOME_LABELS = Object.freeze({
  'Allow for this session': '允许本次会话',
  'Always allow': '始终允许',
  Deny: '拒绝',
  'Always deny': '始终拒绝',
  'Got it': '知道了',
})

function safeStorage(getStorage) {
  try {
    if (typeof getStorage === 'function') return getStorage()
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  } catch {
    /* ignore storage access errors */
  }
  return null
}

function normalizeWorkspaceKey(workspaceId, workspacePath, workspaceTitle) {
  if (workspacePath) {
    return String(workspacePath).trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  }
  if (workspaceId) return 'ws:' + String(workspaceId)
  if (workspaceTitle) return 'title:' + String(workspaceTitle)
  return 'unknown'
}

export function extractPendingTitle(item) {
  if (!item || typeof item !== 'object') return 'AI 交互'
  const carrier = item.carrier && typeof item.carrier === 'object' ? item.carrier : item
  if (carrier.kind === 'approval') {
    return String(carrier.toolName || item.title || '权限审批')
  }
  if (carrier.kind === 'plan-review') {
    return String(item.title || '计划确认')
  }
  const questions = Array.isArray(carrier.questions) ? carrier.questions : []
  if (questions.length === 1 && isCuaFirstUseQuestion(questions[0])) {
    return '新功能：自动电脑操作'
  }
  const approvalMatch = matchApprovalIntentQuestion(questions)
  if (approvalMatch) {
    const display = approvalMatch.intent.display
    const localized = resolveLocalizedValue(
      display && display.question,
      approvalMatch.question.header || approvalMatch.question.question || '授权确认',
    )
    return localized.slice(0, 64)
  }
  if (questions.length > 0 && (questions[0].header || questions[0].question)) {
    return String(questions[0].header || questions[0].question).slice(0, 64)
  }
  return String(item.title || 'AI 提问')
}

export function extractPendingDetail(item) {
  if (!item || typeof item !== 'object') return ''
  const carrier = item.carrier && typeof item.carrier === 'object' ? item.carrier : item
  if (carrier.kind === 'approval') {
    if (carrier.reason && typeof carrier.reason === 'object') {
      return String(carrier.reason.zh || carrier.reason.en || '')
    }
    if (typeof carrier.reason === 'string') return carrier.reason
    return String(item.detail || '')
  }
  const questions = Array.isArray(carrier.questions) ? carrier.questions : []
  if (questions.length === 1 && isCuaFirstUseQuestion(questions[0])) {
    return 'DeepSeek Harness 现可代你操作桌面应用'
  }
  const approvalMatch = matchApprovalIntentQuestion(questions)
  if (approvalMatch) {
    const display = approvalMatch.intent.display
    return resolveLocalizedValue(
      display && display.detail,
      approvalMatch.question.detail || approvalMatch.question.question || '',
    )
  }
  if (questions.length > 0) {
    const q = questions[0]
    const primary = String(q.question || q.header || '')
    if (questions.length > 1) return `${primary}（共 ${questions.length} 题）`
    return primary
  }
  return String(item.detail || '')
}

/** Convert a NativePendingCard outcome into a concise Chinese history label. */
export function summarizeAiOutcome(kind, outcomeOrValue) {
  const unwrapped =
    outcomeOrValue && typeof outcomeOrValue === 'object' && outcomeOrValue.kind === 'result'
      ? outcomeOrValue.value
      : outcomeOrValue

  if (kind === 'approval') {
    const raw =
      typeof unwrapped === 'string'
        ? unwrapped.trim().toLowerCase()
        : unwrapped && typeof unwrapped === 'object'
          ? String(unwrapped.decision || unwrapped.outcome || unwrapped.result || '')
              .trim()
              .toLowerCase()
          : ''
    if (raw === 'allowed-once' || raw === 'allow' || raw === 'allowed') {
      return { decision: 'allowed-once', summary: '已允许本次' }
    }
    if (raw === 'rejected' || raw === 'reject' || raw === 'denied') {
      return { decision: 'rejected', summary: '已拒绝' }
    }
    if (raw === 'cancelled' || raw === 'canceled') {
      return { decision: 'cancelled', summary: '已取消' }
    }
    return { decision: 'resolved', summary: '已处理' }
  }

  if (unwrapped && typeof unwrapped === 'object' && Array.isArray(unwrapped.answers)) {
    const parts = []
    for (const ans of unwrapped.answers) {
      if (!ans || typeof ans !== 'object') continue
      if (Array.isArray(ans.selected)) {
        for (const label of ans.selected) {
          if (label) {
            const rawLabel = String(label)
            parts.push(Object.hasOwn(CUA_OUTCOME_LABELS, rawLabel) ? CUA_OUTCOME_LABELS[rawLabel] : rawLabel)
          }
        }
      }
      if (typeof ans.custom === 'string' && ans.custom.trim()) {
        parts.push(ans.custom.trim())
      }
    }
    const text = parts.join(' / ').slice(0, 84)
    return {
      decision: 'answered',
      summary: text ? '已回答：' + text : '已提交回答',
    }
  }

  if (typeof unwrapped === 'string' && unwrapped.trim()) {
    return { decision: 'answered', summary: '已回答：' + unwrapped.trim().slice(0, 84) }
  }
  return { decision: 'resolved', summary: '已处理' }
}

function sanitizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || !raw.id) return null
  const workspaceId = raw.workspaceId ? String(raw.workspaceId) : null
  const workspacePath = String(raw.workspacePath || '')
  const workspaceTitle = String(raw.workspaceTitle || '未知工作区')
  return {
    id: String(raw.id),
    pendingKey: String(raw.pendingKey || ''),
    kind: String(raw.kind || 'question'),
    title: String(raw.title || 'AI 交互'),
    detail: String(raw.detail || ''),
    decision: String(raw.decision || 'resolved'),
    decisionSummary: String(raw.decisionSummary || '已处理'),
    sessionId: String(raw.sessionId || ''),
    sessionTitle: String(raw.sessionTitle || raw.sessionId || ''),
    workspaceId,
    workspaceTitle,
    workspacePath,
    workspaceKey: String(raw.workspaceKey || normalizeWorkspaceKey(workspaceId, workspacePath, workspaceTitle)),
    isSubagent: Boolean(raw.isSubagent),
    parentSessionId: raw.parentSessionId ? String(raw.parentSessionId) : null,
    createdAt: Number(raw.createdAt) || Date.now(),
    resolvedAt: Number(raw.resolvedAt) || Number(raw.createdAt) || Date.now(),
  }
}

export function createAiInteractionHistory(deps = {}) {
  const getState = typeof deps.getState === 'function' ? deps.getState : () => ({})
  const patch = typeof deps.patch === 'function' ? deps.patch : () => {}
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const getStorage = deps.getStorage
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  const prevPendingByKey = new Map()
  const explicitlyRecorded = new Map()
  let seq = 0

  function currentHistory() {
    const st = getState()
    return st && Array.isArray(st.aiInteractionHistory) ? st.aiInteractionHistory : []
  }

  function allowStoreNew() {
    const st = getState()
    const cfg = st && st.notificationSettings
    return !cfg || cfg.storeAiInteractions !== false
  }

  function persistLocal(list) {
    if (rpc) return
    const storage = safeStorage(getStorage)
    if (!storage) return
    try {
      storage.setItem(AI_HISTORY_STORAGE_KEY, JSON.stringify(list))
    } catch {
      /* ignore quota errors */
    }
  }

  function readLegacyLocal() {
    const storage = safeStorage(getStorage)
    if (!storage) return []
    try {
      const raw = storage.getItem(AI_HISTORY_STORAGE_KEY)
      if (!raw) return []
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      return parsed.map(sanitizeRecord).filter(Boolean).slice(0, MAX_AI_HISTORY_ITEMS)
    } catch {
      return []
    }
  }

  function commitLocalState(nextList) {
    const capped = nextList.slice(0, MAX_AI_HISTORY_ITEMS)
    patch({ aiInteractionHistory: capped })
    persistLocal(capped)
    return capped
  }

  function load() {
    const localList = readLegacyLocal()
    if (localList.length > 0) {
      patch({ aiInteractionHistory: localList })
    }
    return localList
  }

  /** Hydrate from Host SQLite and perform one-time migration of legacy localStorage items. */
  async function hydrateFromSql(sqlList) {
    const fromSql = (Array.isArray(sqlList) ? sqlList : []).map(sanitizeRecord).filter(Boolean)
    const inMemory = currentHistory().map(sanitizeRecord).filter(Boolean)
    const legacy = readLegacyLocal()
    const mergedMap = new Map()
    for (const item of fromSql) mergedMap.set(item.id, item)
    for (const item of inMemory) {
      if (!mergedMap.has(item.id)) mergedMap.set(item.id, item)
    }
    const toMigrate = []
    for (const item of legacy) {
      if (!mergedMap.has(item.id)) {
        mergedMap.set(item.id, item)
        toMigrate.push(item)
      }
    }
    const merged = Array.from(mergedMap.values())
      .sort((a, b) => (b.resolvedAt || b.createdAt) - (a.resolvedAt || a.createdAt))
      .slice(0, MAX_AI_HISTORY_ITEMS)
    patch({ aiInteractionHistory: merged })

    if (rpc && legacy.length > 0) {
      try {
        let migratedOk = true
        if (toMigrate.length > 0) {
          const saveRes = await rpc('notifInteractionSave', { items: toMigrate, migrate: true })
          migratedOk = Boolean(saveRes && saveRes.ok !== false)
        }
        if (migratedOk) {
          const storage = safeStorage(getStorage)
          if (storage && typeof storage.removeItem === 'function') {
            storage.removeItem(AI_HISTORY_STORAGE_KEY)
          }
        }
      } catch {
        /* retry migration on next boot */
      }
    }
    return merged
  }

  function pruneRecorded(ts) {
    for (const [k, recordedAt] of Array.from(explicitlyRecorded.entries())) {
      if (ts - recordedAt > 30000) explicitlyRecorded.delete(k)
    }
  }

  function pendingKeyOf(item) {
    if (!item || typeof item !== 'object') return ''
    if (item.id) return String(item.id)
    if (item.sessionId && item.key) return `native:${item.sessionId}:${item.key}`
    if (item.key) return String(item.key)
    return ''
  }

  function snapshotPendingItem(item, ts) {
    const workspaceId = item.workspaceId ? String(item.workspaceId) : null
    const workspacePath = String(item.workspacePath || '')
    const workspaceTitle = String(item.workspaceTitle || '未知工作区')
    return {
      pendingKey: pendingKeyOf(item),
      kind: String(item.kind || (item.carrier && item.carrier.kind) || 'question'),
      title: extractPendingTitle(item),
      detail: extractPendingDetail(item),
      sessionId: String(item.sessionId || ''),
      sessionTitle: String(item.sessionTitle || item.sessionId || ''),
      workspaceId,
      workspaceTitle,
      workspacePath,
      workspaceKey: normalizeWorkspaceKey(workspaceId, workspacePath, workspaceTitle),
      isSubagent: Boolean(item.isSubagent),
      parentSessionId: item.parentSessionId ? String(item.parentSessionId) : null,
      createdAt: Number(item.firstSeenAt) || ts,
    }
  }

  function recordDecision(itemOrPending, outcome, attribution = {}) {
    if (!itemOrPending || typeof itemOrPending !== 'object') return null
    const ts = now()
    pruneRecorded(ts)

    const merged = Object.assign({}, attribution || {}, itemOrPending)
    const pKey = pendingKeyOf(merged)
    const cached = pKey ? prevPendingByKey.get(pKey) : null
    const snap = cached
      ? Object.assign({}, cached, {
          title: extractPendingTitle(merged) || cached.title,
          detail: extractPendingDetail(merged) || cached.detail,
        })
      : snapshotPendingItem(merged, ts)

    if (pKey) explicitlyRecorded.set(pKey, ts)
    if (snap.sessionId && merged.key) {
      explicitlyRecorded.set(`native:${snap.sessionId}:${merged.key}`, ts)
    }

    // Remove resolved key from snoozedPendingKeys even when archiving is toggled off.
    const st = getState()
    if (st && Array.isArray(st.snoozedPendingKeys) && pKey && st.snoozedPendingKeys.includes(pKey)) {
      patch({ snoozedPendingKeys: st.snoozedPendingKeys.filter((k) => k !== pKey) })
    }

    if (!allowStoreNew()) return null

    const parsed = summarizeAiOutcome(snap.kind, outcome)
    seq += 1
    const record = sanitizeRecord(
      Object.assign({}, snap, {
        id: `aih-${ts.toString(36)}-${seq}`,
        decision: parsed.decision,
        decisionSummary: parsed.summary,
        resolvedAt: ts,
      }),
    )
    if (!record) return null

    commitLocalState([record].concat(currentHistory()))
    if (rpc) {
      rpc('notifInteractionSave', { item: record }).catch(() => {})
    }
    return record
  }

  function observePending(mergedItems) {
    const ts = now()
    pruneRecorded(ts)
    const list = Array.isArray(mergedItems) ? mergedItems.filter(Boolean) : []
    const currentKeys = new Set()
    const nextMap = new Map()

    for (const item of list) {
      const k = pendingKeyOf(item)
      if (!k) continue
      currentKeys.add(k)
      nextMap.set(k, snapshotPendingItem(item, ts))
    }

    const newlyResolved = []
    if (allowStoreNew()) {
      for (const [oldKey, snap] of prevPendingByKey.entries()) {
        if (currentKeys.has(oldKey)) continue
        if (explicitlyRecorded.has(oldKey)) continue
        if (oldKey.startsWith('host:') && snap.sessionId) {
          let promoted = false
          for (const nextSnap of nextMap.values()) {
            if (nextSnap.sessionId === snap.sessionId) {
              promoted = true
              break
            }
          }
          if (promoted) continue
        }
        seq += 1
        const rec = sanitizeRecord(
          Object.assign({}, snap, {
            id: `aih-${ts.toString(36)}-${seq}`,
            decision: 'resolved',
            decisionSummary: '已处理',
            resolvedAt: ts,
          }),
        )
        if (rec) newlyResolved.push(rec)
      }
    }

    prevPendingByKey.clear()
    for (const [k, v] of nextMap.entries()) prevPendingByKey.set(k, v)

    if (newlyResolved.length > 0) {
      commitLocalState(newlyResolved.concat(currentHistory()))
      if (rpc) {
        rpc('notifInteractionSave', { items: newlyResolved }).catch(() => {})
      }
    }

    const st = getState()
    if (st && Array.isArray(st.snoozedPendingKeys) && st.snoozedPendingKeys.length > 0) {
      const kept = st.snoozedPendingKeys.filter((k) => currentKeys.has(String(k)))
      if (kept.length !== st.snoozedPendingKeys.length) {
        patch({ snoozedPendingKeys: kept })
      }
    }
  }

  function removeItem(id) {
    const target = String(id || '')
    if (!target) return
    commitLocalState(currentHistory().filter((item) => !item || item.id !== target))
    if (rpc) rpc('notifInteractionDelete', { id: target }).catch(() => {})
  }

  function clearGroup(workspaceKey) {
    const key = String(workspaceKey || '')
    if (!key) return
    commitLocalState(currentHistory().filter((item) => !item || item.workspaceKey !== key))
    if (rpc) rpc('notifInteractionDelete', { workspaceKey: key }).catch(() => {})
  }

  function clearAll() {
    commitLocalState([])
    if (rpc) rpc('notifInteractionDelete', { all: true }).catch(() => {})
  }

  return {
    load,
    hydrateFromSql,
    observePending,
    recordDecision,
    removeItem,
    clearGroup,
    clearAll,
  }
}

/**
 * Pure domain state model for AI composer "Held Messages" (待发消息).
 *
 * Zero DOM, zero React, zero I/O, zero module-level mutable state.
 * Keep exports cleanly tree-shakeable so `client.js` only bundles the tiny
 * capsule-state subset while popover/editor helpers stay in `client-ui-overlays.js`.
 */
import { normalizePathKey } from '../core/paths.js'
import { IMAGE_MEDIA_TYPES, resolveLimits } from './attachments.js'

export const HELD_TABS = Object.freeze(['session', 'workspace', 'detached', 'all'])
export const HELD_MAX_TEXT_CHARS = 200_000

function cleanId(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
}

/** True when a draft/composer snapshot carries any user-authored content (excluding autoFolderRef). */
export function hasHeldContent(draft) {
  if (!draft || typeof draft !== 'object') return false
  const text = String(draft.text === undefined || draft.text === null ? '' : draft.text).trim()
  const refs = Array.isArray(draft.references) ? draft.references.filter((r) => r && cleanId(r.path)) : []
  const atts = Array.isArray(draft.attachments) ? draft.attachments.filter(Boolean) : []
  return text.length > 0 || refs.length > 0 || atts.length > 0
}

/**
 * Validate a held message payload against native DSH image limits.
 * Generic files (`kind === 'file'`) carry no size/count cap and allow 0-byte payloads.
 */
export function validateHeldPayload(payload, hostLimits) {
  if (!hasHeldContent(payload)) {
    return { ok: false, code: 'EMPTY', error: '待发消息不能为空' }
  }
  const text = String((payload && payload.text) || '')
  if (text.length > HELD_MAX_TEXT_CHARS) {
    return { ok: false, code: 'TEXT_TOO_LONG', error: `待发文本超过 ${HELD_MAX_TEXT_CHARS} 字符上限` }
  }
  const atts = Array.isArray(payload && payload.attachments) ? payload.attachments : []
  const limits = resolveLimits(hostLimits)
  const images = atts.filter((a) => a && a.kind === 'image')
  if (images.length > limits.maxImagesPerMessage) {
    return {
      ok: false,
      code: 'TOO_MANY_IMAGES',
      error: `单条消息最多附加 ${limits.maxImagesPerMessage} 张图片`,
    }
  }
  let totalImageBytes = 0
  for (const img of images) {
    const mediaType = String(img.mediaType || '')
      .trim()
      .toLowerCase()
    const normalizedMedia = mediaType === 'image/jpg' ? 'image/jpeg' : mediaType
    if (IMAGE_MEDIA_TYPES.indexOf(normalizedMedia) < 0 || limits.mediaTypes.indexOf(normalizedMedia) < 0) {
      return {
        ok: false,
        code: 'UNSUPPORTED_IMAGE_TYPE',
        error: `图片「${img.name || '图片'}」格式不支持（仅 PNG/JPEG/WebP/GIF）`,
      }
    }
    const size = Number(img.size) || 0
    if (size <= 0) {
      return { ok: false, code: 'INVALID_IMAGE_DATA', error: `图片「${img.name || '图片'}」内容为空` }
    }
    if (size > limits.maxImageBytes) {
      const mb = Math.round(limits.maxImageBytes / (1024 * 1024))
      return { ok: false, code: 'IMAGE_TOO_LARGE', error: `图片「${img.name || '图片'}」超过单张上限 ${mb} MiB` }
    }
    totalImageBytes += size
  }
  if (totalImageBytes > limits.maxMessageImageBytes) {
    const mb = Math.round(limits.maxMessageImageBytes / (1024 * 1024))
    return { ok: false, code: 'IMAGES_TOO_LARGE', error: `图片合计超过 ${mb} MiB 上限` }
  }
  return { ok: true }
}

/**
 * Loose-coupling classification for one held item against live Host state.
 * Never mutates the item; automatically promotes unmatched sessions/workspaces
 * into the `detached` (独立) view while preserving original provenance labels.
 */
export function classifyHeldItem(item, ctx) {
  const c = ctx || {}
  const itemSid = cleanId(item && item.sessionId)
  const itemWsKey = normalizePathKey(item && item.workspacePath)
  const curWsKey = normalizePathKey(c.currentWorkspacePath)
  const activeSid = cleanId(c.activeSessionId)

  const knownSessions = c.knownSessionIds instanceof Set ? c.knownSessionIds : new Set()
  const knownWorkspaces = c.knownWorkspacePaths instanceof Set ? c.knownWorkspacePaths : new Set()
  const sessionsReady = c.sessionsReady === true
  const workspacesReady = c.workspacesReady === true

  let isDetached = false
  let detachReason = null
  if (!itemWsKey && !itemSid) {
    isDetached = true
    detachReason = 'explicit'
  } else if (itemWsKey && workspacesReady && !knownWorkspaces.has(itemWsKey)) {
    isDetached = true
    detachReason = 'workspace-missing'
  } else if (itemSid && sessionsReady && !knownSessions.has(itemSid)) {
    isDetached = true
    detachReason = 'session-missing'
  }

  const inSession = !isDetached && Boolean(activeSid) && itemSid === activeSid
  const inWorkspace = !isDetached && Boolean(curWsKey) && itemWsKey === curWsKey

  const wsTitles = c.workspaceTitlesByPath instanceof Map ? c.workspaceTitlesByPath : null
  const sessTitles = c.sessionTitlesById instanceof Map ? c.sessionTitlesById : null
  const liveWsTitle = (wsTitles && wsTitles.get(itemWsKey)) || String((item && item.workspaceTitle) || '')
  const liveSessionTitle = (sessTitles && sessTitles.get(itemSid)) || String((item && item.sessionTitle) || '')

  let provenanceLabel = ''
  if (isDetached) {
    if (detachReason === 'explicit') {
      provenanceLabel = '独立备忘'
    } else {
      const originParts = [item && item.workspaceTitle, item && item.sessionTitle].filter(Boolean)
      provenanceLabel = originParts.length > 0 ? '独立 · 原属：' + originParts.join(' / ') : '独立（原属已移除）'
    }
  } else if (inSession) {
    provenanceLabel = '当前会话'
  } else if (inWorkspace) {
    provenanceLabel = itemSid ? '会话：' + (liveSessionTitle || itemSid) : '本工作区（未绑会话）'
  } else {
    provenanceLabel = [liveWsTitle || (item && item.workspacePath), liveSessionTitle || itemSid || '工作区待发']
      .filter(Boolean)
      .join(' / ')
  }

  return {
    isDetached,
    detachReason,
    inSession,
    inWorkspace,
    liveWsTitle,
    liveSessionTitle,
    provenanceLabel,
    canJumpToOriginSession: !isDetached && inWorkspace && Boolean(itemSid) && itemSid !== activeSid,
    canReassignToCurrent: Boolean(activeSid) && !inSession,
  }
}

/** Pinned items first, then FIFO by createdAt ascending (like a reminder checklist). */
export function sortHeldItems(items) {
  return (Array.isArray(items) ? items : []).slice().sort((a, b) => {
    const pinDiff = (b && b.pinned ? 1 : 0) - (a && a.pinned ? 1 : 0)
    if (pinDiff !== 0) return pinDiff
    const tDiff = (Number(a && a.createdAt) || 0) - (Number(b && b.createdAt) || 0)
    if (tDiff !== 0) return tDiff
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''))
  })
}

export function countHeldBuckets(items, ctx) {
  const list = Array.isArray(items) ? items : []
  const counts = { session: 0, workspace: 0, detached: 0, all: list.length }
  for (const item of list) {
    if (!item) continue
    const meta = classifyHeldItem(item, ctx)
    if (meta.inSession) counts.session += 1
    if (meta.inWorkspace) counts.workspace += 1
    if (meta.isDetached) counts.detached += 1
  }
  return counts
}

export function filterAndSortHeldItems(items, tab, ctx) {
  const list = Array.isArray(items) ? items : []
  const classified = []
  const counts = { session: 0, workspace: 0, detached: 0, all: 0 }
  for (const item of list) {
    if (!item) continue
    const meta = classifyHeldItem(item, ctx)
    counts.all += 1
    if (meta.inSession) counts.session += 1
    if (meta.inWorkspace) counts.workspace += 1
    if (meta.isDetached) counts.detached += 1
    classified.push({ item, meta })
  }
  let filtered = classified
  if (tab === 'session') filtered = classified.filter((r) => r.meta.inSession)
  else if (tab === 'workspace') filtered = classified.filter((r) => r.meta.inWorkspace)
  else if (tab === 'detached') filtered = classified.filter((r) => r.meta.isDetached)
  const sortedItems = sortHeldItems(filtered.map((r) => r.item))
  const metaById = new Map(filtered.map((r) => [r.item.id, r.meta]))
  return {
    rows: sortedItems.map((item) => ({ item, meta: metaById.get(item.id) })),
    counts,
  }
}

/**
 * Derive capsule button face, independent pinning, and default open tabs.
 * Zero extra buttons in `.fm-cmd`: the capsule doubles as `存入待发` when
 * composer has stashable content, and `待发` otherwise.
 */
export function resolveCapsuleState(ctx) {
  const c = ctx || {}
  const isArchived = Boolean(c.isArchived)
  const composerNonEmpty = !isArchived && Boolean(c.composerNonEmpty)
  const sessionCount = Math.max(0, Number(c.sessionCount) || 0)
  const workspaceCount = Math.max(0, Number(c.workspaceCount) || 0)
  const detachedCount = Math.max(0, Number(c.detachedCount) || 0)
  const allCount = Math.max(0, Number(c.allCount) || 0)
  const hasSession = Boolean(cleanId(c.activeSessionId))
  const hasWorkspace = Boolean(normalizePathKey(c.currentWorkspacePath))
  const turnEndPulse = Boolean(c.turnEndPulse && sessionCount > 0 && !composerNonEmpty)

  const mode = composerNonEmpty ? 'save' : 'open'
  const badgeCount = hasSession ? sessionCount : hasWorkspace ? workspaceCount : detachedCount
  const alwaysPinned = composerNonEmpty || sessionCount > 0 || turnEndPulse
  const label = mode === 'save' ? '存入待发' : '待发'

  let defaultLeftTab = 'session'
  if (!hasSession) {
    if (hasWorkspace) defaultLeftTab = 'workspace'
    else defaultLeftTab = detachedCount > 0 || allCount === 0 ? 'detached' : 'all'
  }
  const defaultRightTab = hasWorkspace ? 'workspace' : 'all'

  return {
    mode,
    label,
    badgeCount,
    alwaysPinned,
    turnEndPulse,
    defaultLeftTab,
    defaultRightTab,
  }
}

/** Resolve default soft-binding metadata when clicking `+ 新建` inside any tab. */
export function resolveNewItemBinding(activeTab, ctx) {
  const c = ctx || {}
  const sid = cleanId(c.activeSessionId)
  const wsPath = String(c.currentWorkspacePath || '').trim()
  const wsTitle = String(c.currentWorkspaceTitle || '').trim()
  const sTitle = String(c.activeSessionTitle || '').trim()

  if (activeTab === 'detached') {
    return { sessionId: '', sessionTitle: '', workspacePath: '', workspaceTitle: '' }
  }
  if (activeTab === 'workspace') {
    return wsPath
      ? { sessionId: '', sessionTitle: '', workspacePath: wsPath, workspaceTitle: wsTitle }
      : { sessionId: '', sessionTitle: '', workspacePath: '', workspaceTitle: '' }
  }
  if (sid) {
    return { sessionId: sid, sessionTitle: sTitle, workspacePath: wsPath, workspaceTitle: wsTitle }
  }
  if (wsPath) {
    return { sessionId: '', sessionTitle: '', workspacePath: wsPath, workspaceTitle: wsTitle }
  }
  return { sessionId: '', sessionTitle: '', workspacePath: '', workspaceTitle: '' }
}

function draftsEqual(a, b) {
  if (!a || !b) return false
  if (String(a.text || '') !== String(b.text || '')) return false
  const aRefs = (Array.isArray(a.references) ? a.references : []).map((r) => normalizePathKey(r && r.path)).join('|')
  const bRefs = (Array.isArray(b.references) ? b.references : []).map((r) => normalizePathKey(r && r.path)).join('|')
  if (aRefs !== bRefs) return false
  const aAtts = (Array.isArray(a.attachments) ? a.attachments : [])
    .map((x) => (x && (x.blobId || x.fingerprint || x.id)) || '')
    .join('|')
  const bAtts = (Array.isArray(b.attachments) ? b.attachments : [])
    .map((x) => (x && (x.blobId || x.fingerprint || x.id)) || '')
    .join('|')
  return aAtts === bAtts
}

/**
 * Inline edit exit state machine:
 * - `cancel-button`: discard changes (or remove new card), keep popover open.
 * - `escape` / `outside-card` / `outside-popover`: auto-save; if edited to blank,
 *   revert existing items (preventing silent deletion) or silently discard blank new cards.
 */
export function resolveEditExitAction(beforeDraft, afterDraft, trigger, isNew) {
  const closePopover = trigger === 'outside-popover'
  if (trigger === 'cancel-button') {
    return { action: isNew ? 'discard-new' : 'revert', closePopover: false, notify: '' }
  }
  if (!hasHeldContent(afterDraft)) {
    if (isNew) {
      return { action: 'discard-new', closePopover, notify: '' }
    }
    return { action: 'revert', closePopover, notify: '内容为空，已恢复原内容' }
  }
  if (!isNew && draftsEqual(beforeDraft, afterDraft)) {
    return { action: 'noop', closePopover, notify: '' }
  }
  return { action: 'save', closePopover, notify: '' }
}

/**
 * Turn-end gentle reminder predicate driven by real `polling.onTurnEnd(sessionId)`.
 * Never fires for manual cancel (`stopWindow`), zero held items, or when popover is open.
 */
export function shouldTriggerTurnEndPulse({ finishedSessionId, activeSessionId, sessionHeldCount, popoverOpen }) {
  const fin = cleanId(finishedSessionId)
  const act = cleanId(activeSessionId)
  if (!fin || !act || fin !== act) return false
  if (popoverOpen === true) return false
  return Number(sessionHeldCount) > 0
}

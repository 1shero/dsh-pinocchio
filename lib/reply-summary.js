/**
 * Host-side structured reply summary service for unopened AI sessions (`lib/reply-summary.js`).
 *
 * Responsibilities:
 * - Reads ONLY the newest `assistant/message` plain text body via
 *   `extractLatestAssistantFullText` (strictly excludes reasoning/thinking,
 *   tool calls, and user prompts);
 * - Prompts the configured Supervisor summary model (auto-lowest-effort fallback)
 *   to output strict JSON `{ headline, details[0..2], status }`, totaling at most
 *   3 concise sentences;
 * - Skips LLM for short replies (<= 60 chars) or when Notification Center AI
 *   summary is turned off (returns clean 60-char truncated plain text);
 * - Gracefully falls back to 60-char truncation on timeout (6s) or parse/LLM error
 *   so notifications are never silently dropped.
 *
 * Zero module-level mutable state.
 */
import crypto from 'node:crypto'
import {
  extractLatestAssistantFullText,
  prepareSummaryInput,
  resolveSummaryModelSpec,
  streamLlmText,
} from './card-summary.js'
import { normalizeNotificationWorkspaceKey } from './notification-store.js'
import { readHostModelCatalog } from './host-compat.js'
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings-schema.js'

export const REPLY_SUMMARY_SHORT_LIMIT = 60
export const REPLY_SUMMARY_TRUNCATE_LIMIT = 60
export const REPLY_SUMMARY_TIMEOUT_MS = 6000

export const DEFAULT_REPLY_SUMMARY_PROMPT = [
  '你是桌面通知摘要器。只根据给定的 AI 回复正文，输出一个严格的 JSON 对象，不要包含任何 Markdown 代码块或多余说明：',
  '{"headline":"一句话核心结论（≤28字）","details":["补充要点1（可选，≤42字）","补充要点2（可选，≤42字）"],"status":"done"}',
  '规则：',
  '1. headline 与 details 合计最多 3 句话，语言与原文一致，禁止开场套话与 Markdown 符号；',
  '2. 仅依据正文事实压缩，剥离代码细节与客套反问；如果一句话就能说清，details 返回空数组 []；',
  '3. status 仅允许 "done"（已完成/已回答）、"needs_input"（需要用户确认或提供信息）、"error"（遇到错误/受阻）。',
].join('\n')

function sha1(value) {
  return crypto
    .createHash('sha1')
    .update(String(value == null ? '' : value))
    .digest('hex')
}

function stripMarkdownToPlain(raw) {
  return String(raw == null ? '' : raw)
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_~>]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim()
}

/** Cleanly strip Markdown and truncate plain reply text to `limit` characters. */
export function truncatePlainReply(rawText, limit = REPLY_SUMMARY_TRUNCATE_LIMIT) {
  const flat = stripMarkdownToPlain(rawText).replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  const max = Math.max(10, Number(limit) || REPLY_SUMMARY_TRUNCATE_LIMIT)
  if (flat.length <= max) return flat
  return flat.slice(0, max).trimEnd() + '…'
}

function extractFirstJsonObject(text) {
  const cleaned = String(text || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/i, '')
    .trim()
  const start = cleaned.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < cleaned.length; i += 1) {
    const ch = cleaned[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(cleaned.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function cleanSentence(text, maxLen) {
  const plain = stripMarkdownToPlain(text).replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!plain) return ''
  return plain.length > maxLen ? plain.slice(0, maxLen).trimEnd() + '…' : plain
}

/**
 * Parse structured LLM JSON `{ headline, details[0..2], status }` into a safe,
 * bounded <= 3 sentence display model, with automatic fallback on malformed output.
 */
export function parseStructuredReplySummary(rawOutput, fallbackReplyText = '') {
  const parsed = extractFirstJsonObject(rawOutput)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const headline = cleanSentence(parsed.headline || parsed.summary || parsed.title || '', 72)
    const rawDetails = Array.isArray(parsed.details)
      ? parsed.details
      : Array.isArray(parsed.bullets)
        ? parsed.bullets
        : Array.isArray(parsed.sentences)
          ? parsed.sentences
          : []
    const details = []
    for (const item of rawDetails) {
      const s = cleanSentence(item, 96)
      if (!s || s === headline || details.includes(s)) continue
      details.push(s)
      if (details.length >= 2) break
    }
    const rawStatus = String(parsed.status || 'done')
      .trim()
      .toLowerCase()
    const status = rawStatus === 'needs_input' || rawStatus === 'error' ? rawStatus : 'done'
    if (headline) {
      return { ok: true, headline, details, status }
    }
  }

  // Fallback: if model returned plain prose instead of JSON, split into <= 3 concise sentences.
  const plainOut = stripMarkdownToPlain(rawOutput)
  if (plainOut && !plainOut.startsWith('{')) {
    const parts = plainOut
      .split(/(?<=[。！？!?])\s*|\n+/)
      .map((s) => cleanSentence(s, 84))
      .filter(Boolean)
    if (parts.length > 0) {
      return {
        ok: true,
        headline: parts[0],
        details: parts.slice(1, 3),
        status: 'done',
      }
    }
  }

  return {
    ok: false,
    headline: truncatePlainReply(fallbackReplyText, REPLY_SUMMARY_TRUNCATE_LIMIT),
    details: [],
    status: 'done',
  }
}

export function createReplySummaryService(deps = {}) {
  const getLlm = typeof deps.llm === 'function' ? deps.llm : () => deps.llm || null
  const getModelController =
    typeof deps.modelController === 'function' ? deps.modelController : () => deps.modelController || null
  const getSessionController =
    typeof deps.sessionController === 'function' ? deps.sessionController : () => deps.sessionController || null
  const loadSettings =
    typeof deps.readSettings === 'function' ? deps.readSettings : async () => sanitizeSettings(DEFAULT_SETTINGS)
  const listModels =
    typeof deps.listModels === 'function'
      ? deps.listModels
      : async () => {
          const catalog = await readHostModelCatalog({
            modelController: getModelController,
            sessionController: getSessionController,
          })
          return catalog || { groups: [] }
        }
  const notificationStore = deps.notificationStore || null
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const onUsage = typeof deps.onUsage === 'function' ? deps.onUsage : null
  const timeoutMs =
    Number.isFinite(Number(deps.timeoutMs)) && Number(deps.timeoutMs) > 0
      ? Number(deps.timeoutMs)
      : REPLY_SUMMARY_TIMEOUT_MS

  const summaryCache = new Map() // `${replyHash}|${summaryEnabled ? '1' : '0'}` -> { mode, headline, details, status, at }
  const inflight = new Map()
  let cachedCatalog = null
  let catalogFetchedAt = 0
  let disposed = false

  async function refreshCatalog() {
    if (cachedCatalog && now() - catalogFetchedAt < 60000) return cachedCatalog
    try {
      const cat = await listModels()
      if (cat && typeof cat === 'object') {
        cachedCatalog = cat
        catalogFetchedAt = now()
      }
    } catch {
      /* keep previous catalog */
    }
    return cachedCatalog || { groups: [] }
  }

  async function loadLatestReplyText(sessionId) {
    const controller = getSessionController()
    if (!controller || typeof controller.events !== 'function' || !sessionId) {
      return { text: '', seq: null }
    }
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 5000)
    if (timer && typeof timer.unref === 'function') timer.unref()
    try {
      const page = await controller.events({ address: { kind: 'session', sessionId }, maxMessages: 20 }, abort.signal)
      const records = page && Array.isArray(page.records) ? page.records : []
      return extractLatestAssistantFullText(records)
    } catch {
      return { text: '', seq: null }
    } finally {
      clearTimeout(timer)
    }
  }

  function pruneCache() {
    if (summaryCache.size <= 160) return
    const entries = Array.from(summaryCache.entries()).sort((a, b) => a[1].at - b[1].at)
    for (const [k] of entries.slice(0, summaryCache.size - 120)) {
      summaryCache.delete(k)
    }
  }

  async function summarizeSessionReply(params = {}) {
    if (disposed) return { ok: false, reason: 'disposed' }
    const sessionId = String(params.sessionId || '').trim()
    if (!sessionId) return { ok: false, reason: 'missing-session-id' }

    const extracted =
      typeof params.overrideReplyText === 'string' && params.overrideReplyText.trim()
        ? { text: params.overrideReplyText.trim(), seq: params.seq ?? null }
        : await loadLatestReplyText(sessionId)

    const fullText = String(extracted.text || '').trim()
    if (!fullText) return { ok: false, reason: 'empty' }

    const seq = extracted.seq === null || extracted.seq === undefined ? null : Number(extracted.seq)
    const rawPreview = truncatePlainReply(fullText, REPLY_SUMMARY_TRUNCATE_LIMIT)
    const replyHash = sha1(`${sessionId}|${seq === null ? '' : seq}|${fullText.slice(0, 4000)}`)

    const notifSettings =
      notificationStore && typeof notificationStore.getSettings === 'function'
        ? await notificationStore.getSettings()
        : { replyPopupEnabled: true, replySummaryEnabled: true, storeAiReplies: true }

    const wantSummary = notifSettings.replySummaryEnabled !== false
    const cacheKey = `${replyHash}|${wantSummary ? '1' : '0'}`

    let summaryResult = summaryCache.get(cacheKey) || null
    if (!summaryResult) {
      if (inflight.has(cacheKey)) {
        summaryResult = await inflight.get(cacheKey)
      } else {
        const task = (async () => {
          const startedAt = now()
          const plainLen = stripMarkdownToPlain(fullText).length
          if (plainLen <= REPLY_SUMMARY_SHORT_LIMIT) {
            return { mode: 'short', headline: rawPreview, details: [], status: 'done', at: now() }
          }
          if (!wantSummary) {
            return { mode: 'truncated', headline: rawPreview, details: [], status: 'done', at: now() }
          }
          const appSettings = sanitizeSettings(await loadSettings().catch(() => DEFAULT_SETTINGS))
          const catalog = await refreshCatalog()
          const spec = resolveSummaryModelSpec(appSettings.ai, catalog)
          const prepared = prepareSummaryInput(fullText)
          const inputText = prepared.text || fullText
          const abort = new AbortController()
          const timer = setTimeout(() => abort.abort(), timeoutMs)
          if (timer && typeof timer.unref === 'function') timer.unref()
          try {
            const res = await streamLlmText({
              llm: getLlm(),
              spec,
              systemPrompt: DEFAULT_REPLY_SUMMARY_PROMPT,
              userText: inputText,
              maxTokens: 240,
              purpose: 'notif-reply-summary',
              signal: abort.signal,
              onUsage,
              usageMeta: {
                kind: 'reply-summary',
                sessionId: String(params.sessionId || ''),
                workspaceId: String(params.workspaceId || ''),
                seq: params.seq != null ? Number(params.seq) : null,
              },
              now,
            })
            if (!res || !res.ok || !res.text) {
              onLog({
                event: 'notif-reply-summary-fallback',
                code: (res && res.code) || 'failed',
                ms: now() - startedAt,
              })
              return { mode: 'truncated', headline: rawPreview, details: [], status: 'done', at: now() }
            }
            const parsed = parseStructuredReplySummary(res.text, fullText)
            onLog({ event: 'notif-reply-summary', ok: parsed.ok, ms: now() - startedAt })
            return {
              mode: parsed.ok ? 'llm' : 'truncated',
              headline: parsed.headline || rawPreview,
              details: parsed.details || [],
              status: parsed.status || 'done',
              at: now(),
            }
          } finally {
            clearTimeout(timer)
          }
        })()
        inflight.set(cacheKey, task)
        try {
          summaryResult = await task
          if (summaryResult && summaryResult.status === 'done' && summaryResult.mode === 'llm') {
            summaryCache.set(cacheKey, summaryResult)
            pruneCache()
          }
        } finally {
          inflight.delete(cacheKey)
        }
      }
    }

    const ts = now()
    const workspaceId = params.workspaceId ? String(params.workspaceId) : null
    const workspacePath = String(params.workspacePath || '')
    const workspaceTitle = String(params.workspaceTitle || '未知工作区')
    const workspaceKey = normalizeNotificationWorkspaceKey(workspaceId, workspacePath, workspaceTitle)
    const sessionTitle = String(params.sessionTitle || sessionId)

    const record = {
      id: `air-${ts.toString(36)}-${replyHash.slice(0, 8)}`,
      sessionId,
      workspaceId,
      workspacePath,
      workspaceTitle,
      workspaceKey,
      sessionTitle,
      seq,
      replyHash,
      mode: summaryResult.mode,
      headline: summaryResult.headline || rawPreview,
      details: Array.isArray(summaryResult.details) ? summaryResult.details.slice(0, 2) : [],
      status: summaryResult.status || 'done',
      rawPreview,
      createdAt: ts,
    }

    let stored = false
    if (params.commit === true && notifSettings.storeAiReplies !== false && notificationStore) {
      if (disposed) return { ok: false, reason: 'disposed' }
      await notificationStore.saveAiReply(record)
      stored = true
    }

    return { ok: true, record, stored }
  }

  function clear() {
    summaryCache.clear()
    inflight.clear()
  }

  function dispose() {
    disposed = true
    clear()
  }

  return {
    summarizeSessionReply,
    clear,
    dispose,
  }
}

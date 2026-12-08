/**
 * Pure deterministic engine for Prism Gazette ("专属报道") lens (V2):
 * - Built-in 3 editorial stances, 8 publication voices (auto + 7 archetypes), 6 narrative arcs
 * - Code-level cross-issue deduplication (`(relPath, sizeBytes, Math.round(mtimeMs))` & commit SHA)
 * - Anti-padding dynamic story quota calculation (`0` / `1` / `1..3` / `1..4`)
 * - Sentence-safe clipping (`clipAtSentenceBoundary`) & offline interactive HTML sanitizer
 * - Stage 1 pitch validation & anti-hallucination filter
 * - Supplement (`增刊`) capacity splitter (>4 topics or >32,000 tokens)
 * - `gazette v2` 8-block JSON Spec Guard with mandatory approved-file coverage, figure/page clamping & v1 compatibility
 *
 * Zero I/O, zero module-level mutable state.
 */
import { GAZETTE_FULL_READ_LIMITS, isFullReadEligible, isPressPhotoCandidate } from '../prism-scanner.js'
import { extractJsonObjectFromModelText } from '../prism-spec-guard.js'
import {
  GAZETTE_HOUSE_STYLE_RULES,
  GAZETTE_NARRATIVE_ARCS,
  GAZETTE_VOICE_STYLES,
  inferDefaultGazetteVoice,
  normalizeGazetteArc,
  normalizeGazetteVoice,
  resolveEffectiveInteractiveWidgets,
} from './gazette-styles.js'

export {
  GAZETTE_HOUSE_STYLE_RULES,
  GAZETTE_NARRATIVE_ARCS,
  GAZETTE_VOICE_STYLES,
  inferDefaultGazetteVoice,
  normalizeGazetteArc,
  normalizeGazetteVoice,
  resolveEffectiveInteractiveWidgets,
}

export const GAZETTE_NARRATIVE_STANCES = Object.freeze({
  independent: Object.freeze({
    id: 'independent',
    label: '独立/第三方报道',
    promptRule:
      '采用独立第三方调查记者视角：保持客观中立，严格以真实文件证据链与提交历史溯源事件来龙去脉，不自吹自擂，也不臆测未经文件证实的动机。',
  }),
  communicative: Object.freeze({
    id: 'communicative',
    label: '传播性报道',
    promptRule:
      '采用高质量科技/学术传播报道视角：在严格忠于事实的前提下，提炼核心成果价值、创新亮点与面向读者的现实意义，使成果脉络清晰易传。',
  }),
  commentary: Object.freeze({
    id: 'commentary',
    label: '评论性报道',
    promptRule:
      '采用资深专栏评论报道视角：在扎实事实调查基础上，深入剖析架构设计取舍、学术演进逻辑、潜在风险权衡与后续趋势研判，观点有据可依。',
  }),
})

export const GAZETTE_TONE_STYLES = Object.freeze({
  professional: Object.freeze({
    id: 'professional',
    label: '专业/纪实',
    promptRule: '受众为同行核心开发者与研究者：术语精准、行文冷峻克制、信息密度高，如同顶级工程/学术周刊纪实特稿。',
  }),
  accessible: Object.freeze({
    id: 'accessible',
    label: '平实/易读',
    promptRule:
      '受众为跨领域协作者与技术管理者：平实流畅、深入浅出、逻辑递进清晰，把复杂改动与学术进展讲透，同时保持严谨专业报刊文风。',
  }),
  relaxed: Object.freeze({
    id: 'relaxed',
    label: '轻松/愉快',
    promptRule:
      '受众为日常翻阅的泛专业读者：笔触轻快生动、富有人文故事感与阅读趣味，但始终严守专业新闻底线，绝不油腻、浮夸或低幼戏谑。',
  }),
})

export const GAZETTE_SPEC_LIMITS = Object.freeze({
  schemaVersion: 2,
  maxTopicsPerIssue: 4,
  maxFilesPerPitchTopic: 8,
  maxMastheadChars: 48,
  maxEditionSummaryChars: 110,
  maxKickerChars: 24,
  maxHeadlineChars: 64,
  maxDeckChars: 220,
  maxPunchlineChars: 120,
  maxPullQuoteChars: 140,
  maxParagraphsLead: 14,
  maxParagraphsColumn: 9,
  maxParagraphChars: 1400,
  maxBlocksLead: 28,
  maxBlocksColumn: 20,
  maxBriefs: 8,
  maxBriefTitleChars: 34,
  maxBriefTextChars: 180,
  maxFiguresPerStory: 3,
  maxRealFiguresPerStory: 2,
  maxRealFiguresPerIssue: 5,
  maxFiguresPerIssue: 5,
  maxCodeLines: 18,
  maxEquationChars: 600,
  maxWidgetChars: 6144,
  maxWidgetsPerStory: 1,
  maxWidgetsPerIssue: 2,
  maxCaptionChars: 120,
  maxEvidencePathsPerStory: 14,
  maxEvidenceCommitsPerStory: 10,
  maxTrackedDirPromotions: 3,
  tokenBudgetLimit: 32000,
})

const VALID_CHART_KINDS = new Set(['commit-pulse', 'diff-balance', 'category-mix'])
const VALID_CALLOUT_VARIANTS = new Set(['ponder', 'mechanism', 'limitation', 'tradeoff', 'in-brief', 'note'])
const VALID_DOC_PAGE_REGIONS = new Set(['full', 'top', 'middle', 'bottom'])

const AI_CLICHE_CHECKS = Object.freeze([
  { re: /(?:不是|并非|不再是)[^。！？\n]{1,28}(?:而是)/g, label: '「不是…而是…」否定对照' },
  { re: /(?:^|[，。！？\s；：])(?:这|它|其)?是[^，。！？\n]{2,18}(?:[，,]|——)\s*不是/g, label: '「是…不是…」否定对照' },
  { re: /与其说是[^。！？\n]{1,24}不如说是/g, label: '「与其说是…不如说是…」套话' },
  { re: /(?<=[^\s，。！？])(?<![然反从进转])而非[^\s，。！？]{1,12}/g, label: '「…而非…」套话' },
  { re: /(?:不是|并非)孤例/g, label: '「不是孤例」AI 过渡套话' },
  { re: /(?:把)?镜头拉远/g, label: '「把镜头拉远」提示词复读套话' },
])

export function detectAiStyleWarnings(stories) {
  const texts = []
  for (const st of stories) {
    if (!st) continue
    if (st.headline) texts.push(st.headline)
    if (st.deck) texts.push(st.deck)
    if (st.punchline) texts.push(st.punchline)
    for (const blk of Array.isArray(st.blocks) ? st.blocks : []) {
      if (blk && typeof blk.text === 'string' && blk.text) texts.push(blk.text)
    }
  }
  const combined = texts.join('\n')
  if (!combined) return []
  const out = []
  const emDashes = (combined.match(/——/g) || []).length
  if (emDashes >= 2) {
    out.push(`AI 味诊断提示：正文共出现 ${emDashes} 处破折号「——」（建议全篇 ≤1 处）`)
  }
  for (const rule of AI_CLICHE_CHECKS) {
    rule.re.lastIndex = 0
    const hits = combined.match(rule.re)
    if (hits && hits.length > 0) {
      out.push(`AI 味诊断提示：命中 ${hits.length} 处${rule.label}`)
    }
  }
  return out
}

const DANGEROUS_WIDGET_PATTERNS = Object.freeze([
  { re: /<\s*(?:iframe|object|embed|base|meta|form|link|applet|frameset)\b/i, reason: 'disallowed-html-tag' },
  { re: /\bfetch\s*\(/i, reason: 'disallowed-fetch' },
  { re: /\bXMLHttpRequest\b/i, reason: 'disallowed-xhr' },
  { re: /\bWebSocket\b/i, reason: 'disallowed-websocket' },
  { re: /\bEventSource\b/i, reason: 'disallowed-eventsource' },
  { re: /\bsendBeacon\b/i, reason: 'disallowed-beacon' },
  { re: /\bimportScripts\b/i, reason: 'disallowed-import-scripts' },
  { re: /\b(?:window|self|globalThis)\s*\.\s*(?:parent|top|opener|open)\b/i, reason: 'disallowed-parent-access' },
  { re: /(?:^|[^.\w$])open\s*\(/i, reason: 'disallowed-window-open' },
  { re: /\blocation\b/i, reason: 'disallowed-location-access' },
  {
    re: /\[\s*['"`](?:parent|top|opener|cookie|localStorage|sessionStorage|location|eval|Function)['"`]\s*\]/i,
    reason: 'disallowed-bracket-access',
  },
  {
    re: /\b(?:parent|top|opener)\s*\.\s*(?:location|postMessage|document|window|eval)\b/i,
    reason: 'disallowed-top-access',
  },
  { re: /\bdocument\s*\.\s*(?:cookie|domain|write)\b/i, reason: 'disallowed-document-api' },
  { re: /\b(?:localStorage|sessionStorage|indexedDB|caches)\b/i, reason: 'disallowed-storage' },
  { re: /\beval\s*\(/i, reason: 'disallowed-eval' },
  { re: /\bnew\s+Function\b|\bFunction\s*\(/i, reason: 'disallowed-function-ctor' },
  { re: /\bimport\s*\(/i, reason: 'disallowed-dynamic-import' },
  { re: /@import\b/i, reason: 'disallowed-css-import' },
  { re: /\bdata\s*:\s*text\/html\b/i, reason: 'disallowed-data-html-uri' },
  { re: /\b(?:javascript|vbscript)\s*:/i, reason: 'disallowed-script-uri' },
])

function decodeHtmlEntitiesForScan(text) {
  return String(text || '')
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const cp = parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#([0-9]+);?/g, (_, dec) => {
      const cp = parseInt(dec, 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&colon;/gi, ':')
    .replace(/&sol;/gi, '/')
}

function normalizeRelKey(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase()
}

function clipStr(value, maxChars) {
  const clean = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  return clean.length <= maxChars ? clean : clean.slice(0, Math.max(1, maxChars - 1)) + '…'
}

/**
 * Trim prose at the last complete sentence boundary when exceeding `maxChars`,
 * preventing ugly mid-word truncation like `GazettePitchModa…`.
 */
export function clipAtSentenceBoundary(value, maxChars) {
  const clean = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  const limit = Math.max(16, Math.round(Number(maxChars) || GAZETTE_SPEC_LIMITS.maxParagraphChars))
  if (clean.length <= limit) return clean

  const windowText = clean.slice(0, limit)
  const minCut = Math.floor(limit * 0.4)
  const closingQuotes = new Set(['”', '’', '」', '』', '"', "'", ')', '）'])
  const zhEndPunct = new Set(['。', '！', '？', '；'])
  const enEndPunct = new Set(['.', '!', '?', ';'])

  for (let i = windowText.length - 1; i >= minCut; i -= 1) {
    const ch = windowText[i]
    if (zhEndPunct.has(ch)) {
      let cut = i + 1
      if (cut < windowText.length && closingQuotes.has(windowText[cut])) cut += 1
      return windowText.slice(0, cut).trim()
    }
    if (enEndPunct.has(ch)) {
      const nextCh = i + 1 < clean.length ? clean[i + 1] : ''
      const prevCh = i > 0 ? windowText[i - 1] : ''
      // Skip decimals (3.14) and file/identifier dots (core.js)
      if (ch === '.' && /[0-9A-Za-z]/.test(prevCh) && /[0-9A-Za-z]/.test(nextCh)) continue
      if (!nextCh || /\s/.test(nextCh) || closingQuotes.has(nextCh) || /[\u4e00-\u9fff]/.test(nextCh)) {
        let cut = i + 1
        if (cut < windowText.length && closingQuotes.has(windowText[cut])) cut += 1
        return windowText.slice(0, cut).trim()
      }
    }
  }

  // No sentence boundary in last 60% — back off cleanly so ASCII identifiers or [[diff:...]] tokens are not sliced mid-word
  let cut = limit - 1
  if (/[A-Za-z0-9_-]/.test(clean[cut]) && /[A-Za-z0-9_-]/.test(clean[cut - 1] || '')) {
    while (cut > minCut && /[A-Za-z0-9_-]/.test(clean[cut - 1])) {
      cut -= 1
    }
  }
  let sliced = clean.slice(0, Math.max(minCut, cut))
  const lastDiffOpen = sliced.lastIndexOf('[[diff:')
  if (lastDiffOpen >= 0 && sliced.indexOf(']]', lastDiffOpen) < 0) {
    sliced = sliced.slice(0, lastDiffOpen)
  }
  return sliced.trimEnd() + '…'
}

export const INLINE_DIFF_TOKEN_RE = /\[\[diff:([^\]|]+?)(?:\|([^\]]*))?\]\]/g

/**
 * Parse the target portion of an inline diff token:
 *   `rel/path.js@sha#L10-L25`
 *   `rel/path.js@fromSha..toSha#L10-L25`
 *   `rel/path.js#L10`
 *   `rel/path.js`
 */
export function parseInlineDiffTarget(rawTarget, rawLabel = '') {
  let target = String(rawTarget || '').trim()
  const label = clipStr(rawLabel, 64)
  if (!target) return null
  let startLine = 0
  let endLine = 0
  const hashIdx = target.lastIndexOf('#')
  if (hashIdx > 0) {
    const frag = target.slice(hashIdx + 1).trim()
    const lineMatch = /^L?(\d+)(?:\s*[-–]\s*L?(\d+))?$/i.exec(frag)
    if (lineMatch) {
      startLine = Math.max(1, Number.parseInt(lineMatch[1], 10) || 0)
      endLine = lineMatch[2] ? Math.max(startLine, Number.parseInt(lineMatch[2], 10) || startLine) : startLine
      if (endLine - startLine > 80) endLine = startLine + 80
      target = target.slice(0, hashIdx).trim()
    }
  }
  let commit = ''
  let fromCommit = ''
  let toCommit = ''
  const atIdx = target.lastIndexOf('@')
  if (atIdx > 0) {
    const rev = target.slice(atIdx + 1).trim()
    const rangeMatch = /^([0-9a-f]{6,40})\.\.([0-9a-f]{6,40})$/i.exec(rev)
    if (rangeMatch) {
      fromCommit = rangeMatch[1]
      toCommit = rangeMatch[2]
      target = target.slice(0, atIdx).trim()
    } else if (/^[0-9a-f]{6,40}$/i.test(rev)) {
      commit = rev
      target = target.slice(0, atIdx).trim()
    }
  }
  const relPath = target
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '')
  if (!relPath) return null
  return {
    path: relPath,
    commit,
    fromCommit,
    toCommit,
    startLine,
    endLine,
    label,
  }
}

/**
 * Validate and canonicalize inline `[[diff:path@sha#L10-L25|label]]` citations inside prose.
 * Hallucinated or unsafe paths are downgraded to plain label text so no dead Diff links leak to the UI.
 */
export function sanitizeInlineDiffTokens(text, ctx = {}) {
  const raw = String(text == null ? '' : text)
  if (!raw || raw.indexOf('[[diff:') < 0) return raw
  let validPathMap = ctx.validPathMap instanceof Map ? ctx.validPathMap : null
  if (!validPathMap) {
    validPathMap = new Map()
    for (const rel of Array.isArray(ctx.validRelPaths) ? ctx.validRelPaths : []) {
      const clean = String(rel || '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '')
      if (clean) validPathMap.set(clean.toLowerCase(), clean)
    }
  }
  let validCommitMap = ctx.validCommitMap instanceof Map ? ctx.validCommitMap : null
  if (!validCommitMap) {
    validCommitMap = new Map()
    for (const sha of Array.isArray(ctx.validCommitHashes) ? ctx.validCommitHashes : []) {
      const clean = String(sha || '').trim()
      if (clean) {
        validCommitMap.set(clean.toLowerCase(), clean)
        if (clean.length >= 7) validCommitMap.set(clean.slice(0, 7).toLowerCase(), clean)
      }
    }
  }
  const warnings = Array.isArray(ctx.warnings) ? ctx.warnings : null
  const hasPathAllowlist = validPathMap.size > 0
  const hasCommitAllowlist = validCommitMap.size > 0

  return raw.replace(INLINE_DIFF_TOKEN_RE, (_match, rawTarget, rawLabel) => {
    const parsed = parseInlineDiffTarget(rawTarget, rawLabel)
    if (!parsed) return clipStr(rawLabel, 64)
    if (isUnsafePathString(parsed.path)) {
      if (warnings) warnings.push(`已降级非法内联 Diff 路径: ${parsed.path}`)
      return parsed.label || parsed.path.split('/').pop() || ''
    }
    const key = normalizeRelKey(parsed.path)
    const realPath = hasPathAllowlist ? validPathMap.get(key) || '' : parsed.path
    if (!realPath) {
      if (warnings) warnings.push(`已降级未命中仓库清单的内联 Diff 引用: ${parsed.path}`)
      return parsed.label || parsed.path.split('/').pop() || ''
    }
    let revPart = ''
    if (parsed.fromCommit && parsed.toCommit) {
      const realFrom = hasCommitAllowlist
        ? validCommitMap.get(parsed.fromCommit.toLowerCase()) || ''
        : parsed.fromCommit
      const realTo = hasCommitAllowlist ? validCommitMap.get(parsed.toCommit.toLowerCase()) || '' : parsed.toCommit
      if (realFrom && realTo) revPart = `@${realFrom.slice(0, 7)}..${realTo.slice(0, 7)}`
    } else if (parsed.commit) {
      const realSha = hasCommitAllowlist ? validCommitMap.get(parsed.commit.toLowerCase()) || '' : parsed.commit
      if (realSha) revPart = `@${realSha.slice(0, 7)}`
    }
    const linePart =
      parsed.startLine > 0
        ? parsed.endLine > parsed.startLine
          ? `#L${parsed.startLine}-L${parsed.endLine}`
          : `#L${parsed.startLine}`
        : ''
    const labelPart = parsed.label ? `|${parsed.label.replace(/[\[\]|]/g, '')}` : ''
    return `[[diff:${realPath}${revPart}${linePart}${labelPart}]]`
  })
}

/**
 * Host static sanitizer for offline interactive HTML widgets.
 * Allows clean self-contained HTML/CSS/SVG/JS <= 6144 chars and rejects external URLs,
 * network APIs, storage/cookie/parent-frame access, eval/Function, and dangerous tags.
 */
export function sanitizeInteractiveWidgetHtml(rawHtml, maxChars = GAZETTE_SPEC_LIMITS.maxWidgetChars) {
  if (typeof rawHtml !== 'string') return { ok: false, html: '', reason: 'empty-html' }
  const html = rawHtml.trim()
  if (!html) return { ok: false, html: '', reason: 'empty-html' }
  if (html.length > maxChars) {
    return { ok: false, html: '', reason: `widget-exceeds-${maxChars}-chars` }
  }
  const decoded = decodeHtmlEntitiesForScan(html)
  for (const rule of DANGEROUS_WIDGET_PATTERNS) {
    if (rule.re.test(html) || rule.re.test(decoded)) {
      return { ok: false, html: '', reason: rule.reason }
    }
  }
  // Strip ONLY harmless static SVG/XHTML XML namespace attributes (never strip /* ... */ globally!)
  const urlScanSurface = decoded.replace(
    /\bxmlns(?::[a-z0-9_-]+)?\s*=\s*["']https?:\/\/www\.w3\.org\/(?:2000\/svg|1999\/(?:xhtml|xlink))["']/gi,
    '',
  )
  if (/(?:https?:|wss?:|ftp:)\/\//i.test(urlScanSurface)) {
    return { ok: false, html: '', reason: 'disallowed-external-url' }
  }
  if (/(?:src|srcset|href|xlink:href|action|poster)\s*=\s*(?:["']\s*\/\/|\/\/)/i.test(urlScanSurface)) {
    return { ok: false, html: '', reason: 'disallowed-protocol-relative-url' }
  }
  if (/url\s*\(\s*["']?\s*(?:https?:|\/\/)/i.test(urlScanSurface)) {
    return { ok: false, html: '', reason: 'disallowed-css-external-url' }
  }
  return { ok: true, html, reason: '' }
}

const SENSITIVE_REL_PATH_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.git\/config|id_rsa|id_ed25519|[^/]*secret[^/]*|[^/]*credential[^/]*|[^/]+\.(?:pem|key|p12|pfx))$/i

export function isSensitiveRelPath(relPath) {
  const clean = String(relPath || '')
    .trim()
    .replace(/\\/g, '/')
  return Boolean(clean && SENSITIVE_REL_PATH_RE.test(clean))
}

export function isExcludedBySet(relPath, excludedSet) {
  const key = normalizeRelKey(relPath)
  if (!key) return false
  if (excludedSet.has(key)) return true
  const parts = key.split('/')
  let prefix = ''
  for (let i = 0; i < parts.length - 1; i += 1) {
    prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]
    if (excludedSet.has(prefix)) return true
  }
  return false
}

function matchesTrackedTarget(relKey, trackedKey) {
  if (!relKey || !trackedKey) return false
  return relKey === trackedKey || relKey.startsWith(`${trackedKey}/`)
}

function matchesAnyKeyword(text, keywords) {
  if (!text || !Array.isArray(keywords) || keywords.length === 0) return false
  const lower = String(text).toLowerCase()
  return keywords.some((kw) => kw && lower.includes(kw))
}

export function normalizeGazetteStance(raw, fallback = 'independent') {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
  return Object.prototype.hasOwnProperty.call(GAZETTE_NARRATIVE_STANCES, clean) ? clean : fallback
}

export function normalizeGazetteTone(raw, fallback = 'auto') {
  return normalizeGazetteVoice(raw, fallback)
}

/** Deterministic token budget estimator for a full-read file admitted to Stage 2. */
export function estimateFullReadFileTokens(file) {
  if (!file || typeof file !== 'object') return 0
  const tier = Number(file.tier) || 4
  const size = Math.max(0, Number(file.sizeBytes) || 0)
  if (tier === 1) return Math.max(60, Math.ceil(Math.min(size, GAZETTE_FULL_READ_LIMITS.tier1Bytes) / 3.5))
  if (tier === 2) return Math.min(8500, 1800 + Math.ceil(size / 8192))
  if (tier === 3) return 1200
  return 0
}

/**
 * Deterministic Stage 1 dossier builder:
 * - Enforces code-level cross-issue deduplication on unchanged reported files & commits
 * - Promotes modified/new files under `trackedPaths` while keeping unchanged tracked files silent
 * - Applies folder + global blocklist filtering (wishlist overrides blocklist)
 * - Pre-manages dynamic anti-padding story quota (`0` / `1` / `1..3` / `1..4`)
 */
export function computeGazetteMaterialDossier({
  scanResult,
  excludedPaths = [],
  editorialConfig = null,
  globalBlocklist = [],
  reportedSources = null,
  isInitialIssue = true,
  reprintCurrent = false,
} = {}) {
  const files = scanResult && Array.isArray(scanResult.files) ? scanResult.files : []
  const excludedSet = new Set((Array.isArray(excludedPaths) ? excludedPaths : []).map(normalizeRelKey).filter(Boolean))
  const ed = editorialConfig && typeof editorialConfig === 'object' ? editorialConfig : {}
  const activeWishlist = Array.isArray(ed.wishlist) ? ed.wishlist.filter((w) => w && String(w.topic || '').trim()) : []
  const wishlistFileKeys = new Set()
  for (const w of activeWishlist) {
    for (const p of Array.isArray(w.targetPaths) ? w.targetPaths : []) {
      const k = normalizeRelKey(p)
      if (k) wishlistFileKeys.add(k)
    }
  }
  const effectiveBlocklist = Array.from(
    new Set(
      []
        .concat(Array.isArray(globalBlocklist) ? globalBlocklist : [])
        .concat(Array.isArray(ed.blocklist) ? ed.blocklist : [])
        .map((s) =>
          String(s || '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  )
  const trackedKeys = Array.from(
    new Set((Array.isArray(ed.trackedPaths) ? ed.trackedPaths : []).map(normalizeRelKey).filter(Boolean)),
  )

  const reportedFileMap =
    !reprintCurrent && reportedSources && reportedSources.files && typeof reportedSources.files === 'object'
      ? reportedSources.files
      : {}
  const reportedCommitSet = new Set(
    !reprintCurrent && reportedSources && Array.isArray(reportedSources.commits)
      ? reportedSources.commits
          .map((s) =>
            String(s || '')
              .trim()
              .toLowerCase(),
          )
          .filter(Boolean)
      : [],
  )

  const eligibleFiles = []
  const freshFiles = []
  const lockedRelKeys = new Set()
  const pressPhotoCandidates = []
  const trackedByTarget = new Map()

  for (const file of files) {
    if (!file || !file.relPath) continue
    if (isExcludedBySet(file.relPath, excludedSet)) continue
    if (isSensitiveRelPath(file.relPath)) continue
    if (file.isNoise) continue
    const relKey = normalizeRelKey(file.relPath)
    if (!relKey) continue

    if (isPressPhotoCandidate(file)) {
      pressPhotoCandidates.push(file)
    }

    const elig = isFullReadEligible(file)
    if (!elig.eligible) continue
    if (Number(file.tier) === 3 && !isPressPhotoCandidate(file)) continue
    eligibleFiles.push(file)

    const prev = reportedFileMap[relKey] || null
    const unchangedReported = Boolean(
      prev &&
      Number(prev.sizeBytes) === Number(file.sizeBytes) &&
      Number(prev.mtimeMs) === Math.round(Number(file.mtimeMs) || 0),
    )
    const isWishTarget = wishlistFileKeys.has(relKey)

    if (unchangedReported && !isWishTarget) {
      lockedRelKeys.add(relKey)
      continue
    }

    if (!isWishTarget && matchesAnyKeyword(file.relPath, effectiveBlocklist)) {
      continue
    }

    freshFiles.push(file)

    for (const tKey of trackedKeys) {
      if (matchesTrackedTarget(relKey, tKey)) {
        const list = trackedByTarget.get(tKey) || []
        list.push(file)
        trackedByTarget.set(tKey, list)
        break
      }
    }
  }

  freshFiles.sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0))

  const trackedHits = []
  const trackedOverflowNotes = []
  for (const [tKey, list] of trackedByTarget.entries()) {
    const sorted = list.slice().sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0))
    const picked = sorted.slice(0, GAZETTE_SPEC_LIMITS.maxTrackedDirPromotions)
    trackedHits.push(...picked)
    if (sorted.length > picked.length) {
      trackedOverflowNotes.push(
        `持续追踪目录 ${tKey}/ 本期共有 ${sorted.length} 个新/改文件，精选前 ${picked.length} 份深读，其余 ${sorted.length - picked.length} 份附清单综述`,
      )
    }
  }

  const rawCommits =
    scanResult && scanResult.git && scanResult.git.present && Array.isArray(scanResult.git.commits)
      ? scanResult.git.commits
      : []
  const freshCommits = []
  for (const commit of rawCommits.slice(0, 200)) {
    if (!commit || !commit.hash) continue
    const shaKey = String(commit.hash).trim().toLowerCase()
    if (reportedCommitSet.has(shaKey)) continue
    if (matchesAnyKeyword(commit.subject, effectiveBlocklist)) continue
    freshCommits.push(commit)
  }

  const blockedEmptyIncrement = Boolean(
    !isInitialIssue &&
    !reprintCurrent &&
    freshFiles.length === 0 &&
    freshCommits.length === 0 &&
    activeWishlist.length === 0,
  )

  const distinctDirs = new Set(
    freshFiles.map((f) => {
      const idx = f.relPath.indexOf('/')
      return idx > 0 ? f.relPath.slice(0, idx).toLowerCase() : '.'
    }),
  )
  const freshSignal = freshFiles.length + Math.min(8, freshCommits.length) + activeWishlist.length * 2

  let quota
  if (blockedEmptyIncrement) {
    quota = { tier: 'empty', minStories: 0, maxStories: 0 }
  } else if (freshSignal <= 3 && distinctDirs.size <= 2 && activeWishlist.length <= 1) {
    quota = { tier: 'brief-edition', minStories: 1, maxStories: 1 }
  } else if (freshSignal <= 15 && distinctDirs.size <= 3) {
    quota = { tier: 'standard', minStories: 1, maxStories: 3 }
  } else {
    quota = { tier: 'broadsheet', minStories: 1, maxStories: GAZETTE_SPEC_LIMITS.maxTopicsPerIssue }
  }

  return {
    blockedEmptyIncrement,
    quota,
    eligibleFiles,
    freshFiles,
    lockedRelKeys,
    freshCommits,
    trackedHits,
    trackedOverflowNotes,
    activeWishlist,
    wishlistFileKeys,
    effectiveBlocklist,
    pressPhotoCandidates,
  }
}

export function scorePitchObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return -1
  let score = 0
  if (Array.isArray(obj.topics)) score += 12
  if (typeof obj.mastheadTitle === 'string') score += 3
  if (typeof obj.recommendedVoice === 'string') score += 2
  return score
}

export function scoreGazetteObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return -1
  let score = 0
  if (obj.leadStory && typeof obj.leadStory === 'object') score += 12
  if (Array.isArray(obj.columns)) score += 6
  if (typeof obj.mastheadTitle === 'string') score += 4
  if (Array.isArray(obj.briefs)) score += 3
  if (obj.lensId === 'gazette') score += 3
  if (obj.leadStory && Array.isArray(obj.leadStory.blocks)) score += 4
  return score
}

export function scoreDossierObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return -1
  let score = 0
  if (typeof obj.centralQuestion === 'string' && obj.centralQuestion.trim()) score += 8
  if (typeof obj.coreTension === 'string' && obj.coreTension.trim()) score += 5
  if (Array.isArray(obj.keyFindings)) score += 6
  if (Array.isArray(obj.concreteEvidence)) score += 6
  if (Array.isArray(obj.investigatedFiles)) score += 3
  return score
}

export function scoreStoryObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return -1
  let score = 0
  if (typeof obj.headline === 'string' && obj.headline.trim()) score += 10
  if (Array.isArray(obj.blocks)) score += 8
  if (Array.isArray(obj.paragraphs)) score += 4
  if (typeof obj.deck === 'string') score += 2
  if (Array.isArray(obj.evidencePaths)) score += 2
  if (obj.leadStory && typeof obj.leadStory === 'object') score += 5
  return score
}

export function scoreReviewObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return -1
  let score = 0
  if (typeof obj.verdict === 'string') score += 10
  if (obj.scores && typeof obj.scores === 'object' && !Array.isArray(obj.scores)) score += 8
  if (Array.isArray(obj.revisionDirectives)) score += 4
  if (typeof obj.summary === 'string') score += 3
  return score
}

function hasParentTraversalSegment(rawPath) {
  return String(rawPath || '')
    .split(/[\\/]+/)
    .includes('..')
}

/**
 * Validate and repair Stage 1 editorial pitch output (V2):
 * - Extracts recommendedVoice, per-topic narrativeArc & suggestedVisual
 * - Removes hallucinated paths & commit hashes
 * - Drops unchanged locked files (unless explicitly requested in wishlist)
 * - Drops files failing full-read size eligibility
 * - Caps topic count to `[1, maxStories]` (<= 4)
 */
export function validateAndRepairPitchSpec(rawOutput, ctx = {}) {
  const warnings = []
  const parsed =
    rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)
      ? rawOutput
      : extractJsonObjectFromModelText(rawOutput, { scorer: scorePitchObject })
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, topics: [], recommendedVoice: '', warnings: ['阶段 1 选题输出不是合法 JSON 对象'] }
  }

  const validPathMap = new Map()
  for (const rel of Array.isArray(ctx.validRelPaths) ? ctx.validRelPaths : []) {
    const clean = String(rel || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
    if (clean) validPathMap.set(clean.toLowerCase(), clean)
  }
  const validCommitMap = new Map()
  for (const sha of Array.isArray(ctx.validCommitHashes) ? ctx.validCommitHashes : []) {
    const clean = String(sha || '').trim()
    if (clean) {
      validCommitMap.set(clean.toLowerCase(), clean)
      if (clean.length >= 7) validCommitMap.set(clean.slice(0, 7).toLowerCase(), clean)
    }
  }
  const lockedRelKeys = ctx.lockedRelKeys instanceof Set ? ctx.lockedRelKeys : new Set()
  const wishlistFileKeys = ctx.wishlistFileKeys instanceof Set ? ctx.wishlistFileKeys : new Set()
  const fileByRelKey = ctx.fileByRelKey instanceof Map ? ctx.fileByRelKey : new Map()
  const defaultStance = normalizeGazetteStance(ctx.defaultStance, 'independent')
  const maxStories = Math.max(
    1,
    Math.min(GAZETTE_SPEC_LIMITS.maxTopicsPerIssue, Number(ctx.maxStories) || GAZETTE_SPEC_LIMITS.maxTopicsPerIssue),
  )

  const rawRecVoice = normalizeGazetteVoice(parsed.recommendedVoice, '')
  const recommendedVoice = rawRecVoice && rawRecVoice !== 'auto' ? rawRecVoice : ''

  const rawTopics = Array.isArray(parsed.topics) ? parsed.topics : []
  const maxFilesPerTopic = Math.max(
    4,
    Math.min(12, Number(ctx.maxFilesPerTopic) || GAZETTE_SPEC_LIMITS.maxFilesPerPitchTopic),
  )
  const topics = []
  for (let i = 0; i < rawTopics.length && topics.length < maxStories; i += 1) {
    const item = rawTopics[i]
    if (!item || typeof item !== 'object') continue
    const title = clipStr(item.title || item.headline, GAZETTE_SPEC_LIMITS.maxHeadlineChars)
    if (!title) continue
    const angle = clipStr(item.angle || item.summary || item.reason, 140)
    const centralQuestion = clipStr(item.centralQuestion || item.question || '', 100)
    const coherenceScope = clipStr(item.coherenceScope || item.scope || '', 140)
    const stance = normalizeGazetteStance(item.narrativeStance, defaultStance)
    const narrativeArc = normalizeGazetteArc(item.narrativeArc, 'auto')
    const suggestedVisual = clipStr(item.suggestedVisual, 32)

    const filePaths = []
    const seenFiles = new Set()
    for (const rawP of Array.isArray(item.filePaths) ? item.filePaths : []) {
      const key = normalizeRelKey(rawP)
      if (!key || seenFiles.has(key)) continue
      const realRel = validPathMap.get(key)
      if (!realRel) {
        warnings.push(`已剔除阶段 1 幻觉路径: ${rawP}`)
        continue
      }
      if (lockedRelKeys.has(key) && !wishlistFileKeys.has(key)) {
        warnings.push(`已跳过未改动旧闻文件: ${realRel}`)
        continue
      }
      const fileMeta = fileByRelKey.get(key)
      if (fileMeta && !isFullReadEligible(fileMeta).eligible) {
        warnings.push(`已跳过超体积/不可读文件: ${realRel}`)
        continue
      }
      seenFiles.add(key)
      filePaths.push(realRel)
      if (filePaths.length >= maxFilesPerTopic) break
    }

    const commitHashes = []
    const seenCommits = new Set()
    for (const rawSha of Array.isArray(item.commitHashes) ? item.commitHashes : []) {
      const shaKey = String(rawSha || '')
        .trim()
        .toLowerCase()
      const matched = validCommitMap.get(shaKey)
      if (!matched || seenCommits.has(matched.toLowerCase())) continue
      seenCommits.add(matched.toLowerCase())
      commitHashes.push(matched)
      if (commitHashes.length >= 8) break
    }

    topics.push({
      id: clipStr(item.id, 32) || `topic-${topics.length + 1}`,
      title,
      angle,
      ...(centralQuestion ? { centralQuestion } : {}),
      ...(coherenceScope ? { coherenceScope } : {}),
      narrativeStance: stance,
      narrativeArc,
      suggestedVisual,
      filePaths,
      commitHashes,
      wishlistId: item.wishlistId ? String(item.wishlistId).trim() : '',
    })
  }

  const rawBriefCandidates = Array.isArray(parsed.briefCandidates || parsed.sidebarBriefs)
    ? parsed.briefCandidates || parsed.sidebarBriefs
    : []
  const briefCandidates = []
  for (let i = 0; i < rawBriefCandidates.length && briefCandidates.length < GAZETTE_SPEC_LIMITS.maxBriefs; i += 1) {
    const bc = rawBriefCandidates[i]
    if (!bc || typeof bc !== 'object') continue
    const title = clipStr(bc.title, GAZETTE_SPEC_LIMITS.maxBriefTitleChars)
    const summary = clipAtSentenceBoundary(
      bc.summary || bc.text || bc.reason || '',
      GAZETTE_SPEC_LIMITS.maxBriefTextChars,
    )
    const bFiles = []
    const seenB = new Set()
    for (const rawP of Array.isArray(bc.filePaths) ? bc.filePaths : bc.path ? [bc.path] : []) {
      const key = normalizeRelKey(rawP)
      if (!key || seenB.has(key)) continue
      const realRel = validPathMap.get(key)
      if (!realRel) continue
      seenB.add(key)
      bFiles.push(realRel)
      if (bFiles.length >= 3) break
    }
    const bCommits = []
    const seenC = new Set()
    for (const rawSha of Array.isArray(bc.commitHashes) ? bc.commitHashes : bc.commit ? [bc.commit] : []) {
      const matched = validCommitMap.get(
        String(rawSha || '')
          .trim()
          .toLowerCase(),
      )
      if (!matched || seenC.has(matched.toLowerCase())) continue
      seenC.add(matched.toLowerCase())
      bCommits.push(matched)
      if (bCommits.length >= 2) break
    }
    if (!summary && bFiles.length === 0) continue
    briefCandidates.push({
      title: title || (bFiles[0] ? bFiles[0].split('/').pop() : '侧栏快讯'),
      summary,
      filePaths: bFiles,
      commitHashes: bCommits,
    })
  }

  const mastheadTitle = clipStr(parsed.mastheadTitle, GAZETTE_SPEC_LIMITS.maxMastheadChars)
  if (topics.length === 0) {
    return {
      ok: false,
      topics: [],
      briefCandidates: [],
      mastheadTitle,
      recommendedVoice,
      warnings: warnings.concat('未能解析出有效选题'),
    }
  }
  return { ok: true, topics, briefCandidates, mastheadTitle, recommendedVoice, warnings }
}

/**
 * Split user-approved topics into Regular Edition (supplementIndex=0) + Supplements (>=1)
 * whenever topic count exceeds `maxTopicsPerEdition` (4) OR cumulative full-read token estimate
 * exceeds `tokenBudgetLimit` (32,000).
 */
export function partitionTopicsIntoEditions(approvedTopics = [], ctx = {}) {
  const list = Array.isArray(approvedTopics) ? approvedTopics.filter((t) => t && String(t.title || '').trim()) : []
  const fileByRelKey = ctx.fileByRelKey instanceof Map ? ctx.fileByRelKey : new Map()
  const maxTopicsPerEdition = Math.max(1, Number(ctx.maxTopicsPerEdition) || GAZETTE_SPEC_LIMITS.maxTopicsPerIssue)
  const tokenBudgetLimit = Math.max(4000, Number(ctx.tokenBudgetLimit) || GAZETTE_SPEC_LIMITS.tokenBudgetLimit)
  const baseOverheadTokens = 1600

  function topicTokens(topic, alreadyIncludedKeys) {
    let sum = 0
    for (const p of Array.isArray(topic.filePaths) ? topic.filePaths : []) {
      const k = normalizeRelKey(p)
      if (!k || alreadyIncludedKeys.has(k)) continue
      const meta = fileByRelKey.get(k)
      sum += meta ? estimateFullReadFileTokens(meta) : 800
    }
    sum += (Array.isArray(topic.commitHashes) ? topic.commitHashes.length : 0) * 450
    return sum
  }

  const editions = []
  const singleTopicOverBudget = []
  let currentTopics = []
  let currentKeys = new Set()
  let currentTokens = baseOverheadTokens

  for (const topic of list) {
    const soloKeys = new Set()
    const soloTokens = baseOverheadTokens + topicTokens(topic, soloKeys)
    if (soloTokens > tokenBudgetLimit) {
      singleTopicOverBudget.push(String(topic.id || topic.title))
    }

    const addedTokens = topicTokens(topic, currentKeys)
    const wouldExceedCount = currentTopics.length >= maxTopicsPerEdition
    const wouldExceedBudget = currentTopics.length > 0 && currentTokens + addedTokens > tokenBudgetLimit

    if (wouldExceedCount || wouldExceedBudget) {
      editions.push({
        supplementIndex: editions.length,
        topics: currentTopics,
        estimatedTokens: currentTokens,
      })
      currentTopics = []
      currentKeys = new Set()
      currentTokens = baseOverheadTokens
    }

    const freshAdd = topicTokens(topic, currentKeys)
    for (const p of Array.isArray(topic.filePaths) ? topic.filePaths : []) {
      const k = normalizeRelKey(p)
      if (k) currentKeys.add(k)
    }
    currentTopics.push(topic)
    currentTokens += freshAdd
  }

  if (currentTopics.length > 0) {
    editions.push({
      supplementIndex: editions.length,
      topics: currentTopics,
      estimatedTokens: currentTokens,
    })
  }

  return {
    needsSupplement: editions.length > 1,
    singleTopicOverBudget,
    editions,
  }
}

/**
 * Validate and repair `gazette v2` (and legacy `v1`) JSON output:
 * - Anti-hallucination filter on paths, commits & references
 * - Mandatory approved-file guarantee
 * - 8 rich block types: paragraph, subhead, pullquote, callout, figure (incl. 5 vector diagrams), code, equation, widget
 * - Sentence-safe prose clipping (`clipAtSentenceBoundary`)
 * - Offline interactive widget security sanitizer + 1/story & 2/issue quota + allowInteractiveWidgets gate
 * - Real figures (`image` / `doc-page`) capped at <= 2/story & <= 5/issue, total figures <= 3/story
 */
export function validateAndRepairGazetteSpec(rawOutput, ctx = {}) {
  const warnings = []
  const parsed =
    rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)
      ? rawOutput
      : extractJsonObjectFromModelText(rawOutput, { scorer: scoreGazetteObject })
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, spec: null, warnings: ['模型未返回合法的报刊 JSON 对象'] }
  }

  const validPathMap = new Map()
  for (const rel of Array.isArray(ctx.validRelPaths) ? ctx.validRelPaths : []) {
    const clean = String(rel || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
    if (clean) validPathMap.set(clean.toLowerCase(), clean)
  }
  const fileByRelKey = ctx.fileByRelKey instanceof Map ? ctx.fileByRelKey : new Map()
  const stagedReadKeys = new Set(
    Array.from(ctx.stagedReadSet || [])
      .map(normalizeRelKey)
      .filter(Boolean),
  )
  const validCommitMap = new Map()
  for (const sha of Array.isArray(ctx.validCommitHashes) ? ctx.validCommitHashes : []) {
    const clean = String(sha || '').trim()
    if (clean) {
      validCommitMap.set(clean.toLowerCase(), clean)
      if (clean.length >= 7) validCommitMap.set(clean.slice(0, 7).toLowerCase(), clean)
    }
  }
  const docPageCounts = new Map()
  if (ctx.docPageCounts instanceof Map) {
    for (const [k, v] of ctx.docPageCounts.entries()) {
      const nk = normalizeRelKey(k)
      if (nk && Number.isFinite(Number(v)) && Number(v) >= 1) docPageCounts.set(nk, Math.round(Number(v)))
    }
  }

  const defaultStance = normalizeGazetteStance(ctx.narrativeStance, 'independent')
  const requestedVoice = normalizeGazetteVoice(ctx.voiceStyle || ctx.toneStyle || parsed.voiceStyle, 'feature')
  const voiceStyle = requestedVoice === 'auto' ? 'feature' : requestedVoice
  const allowInteractiveWidgets = Boolean(ctx.allowInteractiveWidgets)
  const approvedTopics = Array.isArray(ctx.approvedTopics) ? ctx.approvedTopics : []
  const maxRealFiguresPerStory =
    Number.isFinite(Number(ctx.maxRealFiguresPerStory)) && Number(ctx.maxRealFiguresPerStory) >= 0
      ? Math.min(GAZETTE_SPEC_LIMITS.maxRealFiguresPerStory, Math.round(Number(ctx.maxRealFiguresPerStory)))
      : GAZETTE_SPEC_LIMITS.maxRealFiguresPerStory
  let remainingIssueRealFigures = GAZETTE_SPEC_LIMITS.maxRealFiguresPerIssue
  let remainingIssueWidgets = allowInteractiveWidgets ? GAZETTE_SPEC_LIMITS.maxWidgetsPerIssue : 0

  function sanitizeEvidencePaths(rawList, requiredPaths = []) {
    const out = []
    const seen = new Set()
    const addPath = (rawPath, isRequired) => {
      const key = normalizeRelKey(rawPath)
      if (!key || seen.has(key)) return
      const real = validPathMap.get(key)
      if (!real) {
        if (!isRequired) warnings.push(`已剔除报刊幻觉证据路径: ${rawPath}`)
        return
      }
      seen.add(key)
      out.push(real)
    }
    for (const p of Array.isArray(rawList) ? rawList : []) {
      if (out.length >= GAZETTE_SPEC_LIMITS.maxEvidencePathsPerStory) break
      addPath(p, false)
    }
    for (const reqP of Array.isArray(requiredPaths) ? requiredPaths : []) {
      const key = normalizeRelKey(reqP)
      if (!key || seen.has(key)) continue
      const real = validPathMap.get(key)
      if (!real) continue
      if (out.length >= GAZETTE_SPEC_LIMITS.maxEvidencePathsPerStory) out.pop()
      seen.add(key)
      out.unshift(real)
    }
    return out
  }

  function sanitizeEvidenceCommits(rawList, requiredCommits = []) {
    const out = []
    const seen = new Set()
    for (const rawSha of [].concat(
      Array.isArray(rawList) ? rawList : [],
      Array.isArray(requiredCommits) ? requiredCommits : [],
    )) {
      if (out.length >= GAZETTE_SPEC_LIMITS.maxEvidenceCommitsPerStory) break
      const shaKey = String(rawSha || '')
        .trim()
        .toLowerCase()
      const matched = validCommitMap.get(shaKey)
      if (!matched || seen.has(matched.toLowerCase())) continue
      seen.add(matched.toLowerCase())
      out.push(matched)
    }
    return out
  }

  function sanitizeOneFigure(fig, storyCounters) {
    if (!fig || typeof fig !== 'object') return null
    if (storyCounters.figures >= GAZETTE_SPEC_LIMITS.maxFiguresPerStory) return null
    const kind = String(fig.kind || '')
      .trim()
      .toLowerCase()
    const caption = clipStr(fig.caption, GAZETTE_SPEC_LIMITS.maxCaptionChars)

    if (kind === 'image') {
      if (storyCounters.realFigures >= maxRealFiguresPerStory || remainingIssueRealFigures <= 0) {
        return null
      }
      const rawPath = String(fig.path || '').trim()
      if (!rawPath || hasParentTraversalSegment(rawPath)) {
        warnings.push(`已拒绝非法插图路径: ${rawPath}`)
        return null
      }
      const key = normalizeRelKey(rawPath)
      const real = validPathMap.get(key)
      const meta = fileByRelKey.get(key)
      if (!real || !meta || !isPressPhotoCandidate(meta)) {
        warnings.push(`已剔除不符合新闻配图条件的图片: ${rawPath}`)
        return null
      }
      remainingIssueRealFigures -= 1
      storyCounters.realFigures += 1
      storyCounters.figures += 1
      return { kind: 'image', path: real, caption }
    }

    if (kind === 'doc-page') {
      if (storyCounters.realFigures >= maxRealFiguresPerStory || remainingIssueRealFigures <= 0) {
        return null
      }
      const rawPath = String(fig.path || '').trim()
      if (!rawPath || hasParentTraversalSegment(rawPath)) {
        warnings.push(`已拒绝非法文档插图路径: ${rawPath}`)
        return null
      }
      const key = normalizeRelKey(rawPath)
      const real = validPathMap.get(key)
      const meta = fileByRelKey.get(key)
      if (!real || !meta || Number(meta.tier) !== 2 || !isFullReadEligible(meta).eligible) {
        warnings.push(`已剔除无效文档页插图: ${rawPath}`)
        return null
      }
      if (stagedReadKeys.size > 0 && !stagedReadKeys.has(key)) {
        warnings.push(`已剔除未读文档插图引用: ${real}`)
        return null
      }
      let page = Math.max(1, Math.round(Number(fig.page) || 1))
      const maxPages = docPageCounts.get(key)
      if (maxPages && page > maxPages) {
        warnings.push(`文档插图页码越界已夹紧: ${real} p.${page} -> p.${maxPages}`)
        page = maxPages
      }
      const rawRegion = String(fig.region || 'full')
        .trim()
        .toLowerCase()
      const region = VALID_DOC_PAGE_REGIONS.has(rawRegion) ? rawRegion : 'full'
      remainingIssueRealFigures -= 1
      storyCounters.realFigures += 1
      storyCounters.figures += 1
      return { kind: 'doc-page', path: real, page, region, caption }
    }

    if (kind === 'concept-flow') {
      const nodes = (Array.isArray(fig.nodes) ? fig.nodes : [])
        .filter((n) => n && typeof n === 'object' && String(n.label || '').trim())
        .slice(0, 6)
        .map((n, idx) => ({
          id: clipStr(n.id, 24) || `n${idx + 1}`,
          label: clipStr(n.label, 32),
          sub: clipStr(n.sub, 44),
          accent: Boolean(n.accent),
        }))
      if (nodes.length < 2) return null
      const nodeIds = new Set(nodes.map((n) => n.id))
      const edges = (Array.isArray(fig.edges) ? fig.edges : [])
        .filter((e) => e && nodeIds.has(String(e.from || '')) && nodeIds.has(String(e.to || '')))
        .slice(0, 10)
        .map((e) => ({
          from: String(e.from),
          to: String(e.to),
          label: clipStr(e.label, 28),
        }))
      const direction = fig.direction === 'vertical' ? 'vertical' : 'horizontal'
      storyCounters.figures += 1
      return { kind: 'concept-flow', nodes, edges, direction, caption }
    }

    if (kind === 'before-after') {
      const beforeTitle = clipStr(fig.beforeTitle || '改造前', 36)
      const afterTitle = clipStr(fig.afterTitle || '改造后', 36)
      const beforeItems = (Array.isArray(fig.beforeItems) ? fig.beforeItems : [])
        .map((s) => clipStr(s, 90))
        .filter(Boolean)
        .slice(0, 5)
      const afterItems = (Array.isArray(fig.afterItems) ? fig.afterItems : [])
        .map((s) => clipStr(s, 90))
        .filter(Boolean)
        .slice(0, 5)
      if (beforeItems.length === 0 && afterItems.length === 0) return null
      const deltaSummary = clipStr(fig.deltaSummary, 72)
      storyCounters.figures += 1
      return { kind: 'before-after', beforeTitle, beforeItems, afterTitle, afterItems, deltaSummary, caption }
    }

    if (kind === 'evolution-timeline') {
      const events = (Array.isArray(fig.events) ? fig.events : [])
        .filter((e) => e && typeof e === 'object' && String(e.title || '').trim())
        .slice(0, 6)
        .map((e, idx) => ({
          step: clipStr(e.step, 18) || `S${idx + 1}`,
          title: clipStr(e.title, 44),
          detail: clipStr(e.detail, 90),
        }))
      if (events.length < 2) return null
      storyCounters.figures += 1
      return { kind: 'evolution-timeline', events, caption }
    }

    if (kind === 'stat-strip') {
      const stats = (Array.isArray(fig.stats) ? fig.stats : [])
        .filter((s) => s && typeof s === 'object' && String(s.label || '').trim() && String(s.value ?? '').trim())
        .slice(0, 4)
        .map((s) => ({
          label: clipStr(s.label, 28),
          value: clipStr(s.value, 24),
          delta: clipStr(s.delta, 24),
          tone: ['positive', 'negative', 'accent', 'neutral'].includes(String(s.tone || '').toLowerCase())
            ? String(s.tone).toLowerCase()
            : 'neutral',
        }))
      if (stats.length < 1) return null
      storyCounters.figures += 1
      return { kind: 'stat-strip', stats, caption }
    }

    if (kind === 'economist-chart') {
      const items = (Array.isArray(fig.items) ? fig.items : [])
        .filter(
          (it) => it && typeof it === 'object' && String(it.label || '').trim() && Number.isFinite(Number(it.value)),
        )
        .slice(0, 8)
        .map((it) => ({
          label: clipStr(it.label, 32),
          value: Number(it.value),
          highlight: Boolean(it.highlight),
        }))
      if (items.length < 2) return null
      const tag = clipStr(fig.tag || 'DATA', 24)
      const title = clipStr(fig.title || caption || '关键指标对比', 64)
      const unit = clipStr(fig.unit, 16)
      storyCounters.figures += 1
      return { kind: 'economist-chart', tag, title, unit, items, caption }
    }

    if (kind === 'infographic' || VALID_CHART_KINDS.has(kind)) {
      const rawChart = kind === 'infographic' ? String(fig.chartKind || '').trim() : kind
      const chartKind = VALID_CHART_KINDS.has(rawChart) ? rawChart : 'category-mix'
      storyCounters.figures += 1
      return { kind: 'infographic', chartKind, caption }
    }

    if (kind === 'code-excerpt') {
      const rawPath = String(fig.path || '').trim()
      const key = normalizeRelKey(rawPath)
      const real = validPathMap.get(key)
      const snippet = String(fig.snippet || '')
        .split(/\r?\n/)
        .slice(0, GAZETTE_SPEC_LIMITS.maxCodeLines)
        .join('\n')
        .trim()
      if (real && snippet) {
        storyCounters.figures += 1
        return { kind: 'code-excerpt', path: real, snippet, caption }
      }
    }

    return null
  }

  function sanitizeCodeBlock(raw) {
    const rawSnippet = String(raw.snippet || raw.code || '')
    const lines = rawSnippet.replace(/\r\n/g, '\n').split('\n')
    while (lines.length > 0 && !lines[0].trim()) lines.shift()
    while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop()
    const capped = lines.slice(0, GAZETTE_SPEC_LIMITS.maxCodeLines).join('\n')
    const rawPath = String(raw.path || '').trim()
    const key = normalizeRelKey(rawPath)
    const real = key ? validPathMap.get(key) || '' : ''
    const startLine =
      Number.isFinite(Number(raw.startLine)) && Number(raw.startLine) >= 1 ? Math.floor(Number(raw.startLine)) : 0
    const rawEnd =
      Number.isFinite(Number(raw.endLine)) && Number(raw.endLine) >= startLine ? Math.floor(Number(raw.endLine)) : 0
    const endLine =
      startLine > 0
        ? Math.min(
            startLine + GAZETTE_SPEC_LIMITS.maxCodeLines - 1,
            rawEnd >= startLine ? rawEnd : startLine + Math.max(0, lines.length - 1),
          )
        : 0
    if (!capped && !(real && startLine >= 1)) return null
    const lang = clipStr(raw.lang || raw.language || '', 24).toLowerCase()
    const resolveCommit = (rawSha) => {
      const shaKey = String(rawSha || '')
        .trim()
        .toLowerCase()
      if (!shaKey) return ''
      return validCommitMap.size > 0 ? validCommitMap.get(shaKey) || '' : String(rawSha).trim()
    }
    const commit = resolveCommit(raw.commit)
    const fromCommit = resolveCommit(raw.fromCommit)
    const toCommit = resolveCommit(raw.toCommit)
    const maxHlLine =
      startLine > 0
        ? Math.max(endLine, startLine + GAZETTE_SPEC_LIMITS.maxCodeLines - 1)
        : GAZETTE_SPEC_LIMITS.maxCodeLines
    const parsedHighlights = Array.isArray(raw.highlightLines)
      ? raw.highlightLines
          .map((n) => Math.round(Number(n)))
          .filter((n) => Number.isFinite(n) && n >= 1 && n <= maxHlLine)
          .slice(0, 6)
      : []
    const highlightLines =
      startLine > 1 &&
      parsedHighlights.length > 0 &&
      parsedHighlights.every((n) => n < startLine && n <= GAZETTE_SPEC_LIMITS.maxCodeLines)
        ? parsedHighlights.map((n) => startLine + n - 1).filter((n) => n <= maxHlLine)
        : parsedHighlights
    const caption = clipStr(raw.caption, GAZETTE_SPEC_LIMITS.maxCaptionChars)
    return {
      type: 'code',
      ...(real ? { path: real } : {}),
      ...(commit ? { commit } : {}),
      ...(fromCommit ? { fromCommit } : {}),
      ...(toCommit ? { toCommit } : {}),
      ...(startLine > 0 ? { startLine } : {}),
      ...(endLine >= startLine && startLine > 0 ? { endLine } : {}),
      ...(raw.verifiedSource === true ? { verifiedSource: true } : {}),
      lang,
      snippet: capped,
      ...(highlightLines.length > 0 ? { highlightLines } : {}),
      ...(caption ? { caption } : {}),
    }
  }

  function sanitizeReferences(rawRefs) {
    if (!Array.isArray(rawRefs)) return []
    const out = []
    const seen = new Set()
    for (let i = 0; i < rawRefs.length && out.length < 12; i += 1) {
      const ref = rawRefs[i]
      if (!ref || typeof ref !== 'object') continue
      const key = normalizeRelKey(ref.path)
      const real = key ? validPathMap.get(key) || '' : ''
      if (!real || seen.has(key)) continue
      seen.add(key)
      out.push({
        index:
          Number.isFinite(Number(ref.index)) && Number(ref.index) >= 1 ? Math.round(Number(ref.index)) : out.length + 1,
        path: real,
        label: clipStr(ref.label || real.split('/').pop(), 96),
      })
    }
    return out
  }

  function sanitizeStory(rawStory, topicHint, isLead) {
    if (!rawStory || typeof rawStory !== 'object') return null
    const headline = clipStr(
      rawStory.headline || rawStory.title || (topicHint && topicHint.title),
      GAZETTE_SPEC_LIMITS.maxHeadlineChars,
    )
    if (!headline) return null
    const kicker = clipStr(rawStory.kicker || (isLead ? '头版深度' : '专栏报道'), GAZETTE_SPEC_LIMITS.maxKickerChars)
    const cleanInlineDiff = (str) => sanitizeInlineDiffTokens(str, { validPathMap, validCommitMap, warnings })
    const deck = cleanInlineDiff(
      clipAtSentenceBoundary(rawStory.deck || rawStory.summary || '', GAZETTE_SPEC_LIMITS.maxDeckChars),
    )
    const punchline = clipStr(rawStory.punchline, GAZETTE_SPEC_LIMITS.maxPunchlineChars)
    const punchlineHighlights = Array.isArray(rawStory.punchlineHighlights)
      ? rawStory.punchlineHighlights
          .map((s) => clipStr(s, 36))
          .filter(Boolean)
          .slice(0, 4)
      : []
    const stance = normalizeGazetteStance(
      rawStory.narrativeStance || (topicHint && topicHint.narrativeStance),
      defaultStance,
    )
    const narrativeArc = normalizeGazetteArc(rawStory.narrativeArc || (topicHint && topicHint.narrativeArc), 'auto')

    const maxBlocks = isLead ? GAZETTE_SPEC_LIMITS.maxBlocksLead : GAZETTE_SPEC_LIMITS.maxBlocksColumn
    const storyCounters = { figures: 0, realFigures: 0, widgets: 0 }
    const blocks = []
    const legacyFigures = []

    if (Array.isArray(rawStory.blocks) && rawStory.blocks.length > 0) {
      for (const blk of rawStory.blocks) {
        if (blocks.length >= maxBlocks) break
        if (!blk || typeof blk !== 'object') continue
        const type = String(blk.type || '')
          .trim()
          .toLowerCase()

        if (type === 'paragraph') {
          const text = cleanInlineDiff(clipAtSentenceBoundary(blk.text, GAZETTE_SPEC_LIMITS.maxParagraphChars))
          if (text) blocks.push({ type: 'paragraph', text })
        } else if (type === 'subhead') {
          const text = clipStr(blk.text, 64)
          if (text) blocks.push({ type: 'subhead', text })
        } else if (type === 'pullquote') {
          const text = cleanInlineDiff(clipAtSentenceBoundary(blk.text, GAZETTE_SPEC_LIMITS.maxPullQuoteChars))
          const attribution = clipStr(blk.attribution, 48)
          if (text) blocks.push({ type: 'pullquote', text, ...(attribution ? { attribution } : {}) })
        } else if (type === 'callout') {
          const rawVar = String(blk.variant || 'note')
            .trim()
            .toLowerCase()
          const variant = VALID_CALLOUT_VARIANTS.has(rawVar) ? rawVar : 'note'
          const title = clipStr(blk.title, 56)
          const text = cleanInlineDiff(clipAtSentenceBoundary(blk.text, 480))
          const items = Array.isArray(blk.items)
            ? blk.items
                .map((s) => cleanInlineDiff(clipAtSentenceBoundary(s, 140)))
                .filter(Boolean)
                .slice(0, 5)
            : []
          if (text || items.length > 0) {
            blocks.push({
              type: 'callout',
              variant,
              title,
              text,
              ...(items.length > 0 ? { items } : {}),
            })
          }
        } else if (type === 'figure') {
          const fig = sanitizeOneFigure(blk, storyCounters)
          if (fig) {
            legacyFigures.push(fig)
            blocks.push(Object.assign({ type: 'figure' }, fig))
          }
        } else if (type === 'code') {
          const codeBlk = sanitizeCodeBlock(blk)
          if (codeBlk) blocks.push(codeBlk)
        } else if (type === 'equation') {
          const tex = String(blk.tex || blk.latex || '')
            .trim()
            .slice(0, GAZETTE_SPEC_LIMITS.maxEquationChars)
          const caption = clipStr(blk.caption, GAZETTE_SPEC_LIMITS.maxCaptionChars)
          if (tex) blocks.push({ type: 'equation', tex, ...(caption ? { caption } : {}) })
        } else if (type === 'widget') {
          if (!allowInteractiveWidgets) {
            warnings.push('已跳过交互组件：本刊未开启离线交互组件')
            continue
          }
          if (storyCounters.widgets >= GAZETTE_SPEC_LIMITS.maxWidgetsPerStory || remainingIssueWidgets <= 0) {
            warnings.push('已截断超出配额的交互组件')
            continue
          }
          const sanitized = sanitizeInteractiveWidgetHtml(blk.html, GAZETTE_SPEC_LIMITS.maxWidgetChars)
          if (!sanitized.ok) {
            warnings.push(`已拒绝不安全或超限交互组件 (${sanitized.reason})`)
            continue
          }
          storyCounters.widgets += 1
          remainingIssueWidgets -= 1
          const title = clipStr(blk.title || '交互演示', 56)
          const caption = clipStr(blk.caption, GAZETTE_SPEC_LIMITS.maxCaptionChars)
          const height = Number.isFinite(Number(blk.height))
            ? Math.max(180, Math.min(520, Math.round(Number(blk.height))))
            : 300
          blocks.push({
            type: 'widget',
            title,
            ...(caption ? { caption } : {}),
            html: sanitized.html,
            height,
          })
        }
      }
    }

    // Legacy v1 fallback: synthesize blocks[] from paragraphs[] + figures[] + pullQuote
    if (blocks.length === 0) {
      const maxParas = isLead ? GAZETTE_SPEC_LIMITS.maxParagraphsLead : GAZETTE_SPEC_LIMITS.maxParagraphsColumn
      const rawParas = Array.isArray(rawStory.paragraphs)
        ? rawStory.paragraphs
        : typeof rawStory.body === 'string'
          ? rawStory.body.split(/\n{2,}/)
          : []
      const paras = rawParas
        .map((p) => clipAtSentenceBoundary(p, GAZETTE_SPEC_LIMITS.maxParagraphChars))
        .filter(Boolean)
        .slice(0, maxParas)
      const figs = []
      for (const rawFig of Array.isArray(rawStory.figures) ? rawStory.figures : []) {
        const cleanFig = sanitizeOneFigure(rawFig, storyCounters)
        if (cleanFig) {
          figs.push(cleanFig)
          legacyFigures.push(cleanFig)
        }
      }
      if (figs[0]) blocks.push(Object.assign({ type: 'figure' }, figs[0]))
      for (let i = 0; i < paras.length; i += 1) {
        blocks.push({ type: 'paragraph', text: paras[i] })
        if (i === 1 && figs[1]) blocks.push(Object.assign({ type: 'figure' }, figs[1]))
      }
      const pq = isLead ? clipAtSentenceBoundary(rawStory.pullQuote, GAZETTE_SPEC_LIMITS.maxPullQuoteChars) : ''
      if (pq) blocks.push({ type: 'pullquote', text: pq })
    }

    if (blocks.length === 0 && !punchline) return null

    const derivedParagraphs = blocks
      .filter((b) => b.type === 'paragraph')
      .map((b) => b.text)
      .slice(0, isLead ? GAZETTE_SPEC_LIMITS.maxParagraphsLead : GAZETTE_SPEC_LIMITS.maxParagraphsColumn)
    if (derivedParagraphs.length === 0 && punchline) {
      derivedParagraphs.push(punchline)
    }

    const firstPullQuote = blocks.find((b) => b.type === 'pullquote')
    const pullQuote = clipAtSentenceBoundary(
      rawStory.pullQuote || (firstPullQuote && firstPullQuote.text) || '',
      GAZETTE_SPEC_LIMITS.maxPullQuoteChars,
    )

    const references = sanitizeReferences(rawStory.references)
    const evidencePaths = sanitizeEvidencePaths(
      rawStory.evidencePaths,
      []
        .concat(topicHint && Array.isArray(topicHint.filePaths) ? topicHint.filePaths : [])
        .concat(references.map((r) => r.path)),
    )
    const evidenceCommits = sanitizeEvidenceCommits(
      rawStory.evidenceCommits,
      topicHint && Array.isArray(topicHint.commitHashes) ? topicHint.commitHashes : [],
    )
    const editorialNotes = sanitizeEditorialNotes(rawStory.editorialNotes, { validPathMap, validCommitMap })
    const factCheckNotes = sanitizeFactCheckNotes(rawStory.factCheckNotes)
    return {
      kicker,
      headline,
      ...(deck ? { deck } : {}),
      ...(punchline ? { punchline } : {}),
      ...(punchlineHighlights.length > 0 ? { punchlineHighlights } : {}),
      ...(pullQuote ? { pullQuote } : {}),
      narrativeStance: stance,
      narrativeArc,
      blocks,
      paragraphs: derivedParagraphs,
      figures: legacyFigures,
      ...(references.length > 0 ? { references } : {}),
      evidencePaths,
      evidenceCommits,
      ...(editorialNotes ? { editorialNotes } : {}),
      ...(factCheckNotes ? { factCheckNotes } : {}),
    }
  }

  const leadStory = sanitizeStory(parsed.leadStory, approvedTopics[0] || null, true)
  if (!leadStory) {
    return { ok: false, spec: null, warnings: warnings.concat('缺少有效的头版头条内容 (leadStory)') }
  }

  const rawCols = Array.isArray(parsed.columns) ? parsed.columns : []
  const columns = []
  const maxCols = Math.max(0, GAZETTE_SPEC_LIMITS.maxTopicsPerIssue - 1)
  for (let i = 0; i < rawCols.length && columns.length < maxCols; i += 1) {
    const col = sanitizeStory(rawCols[i], approvedTopics[i + 1] || null, false)
    if (col) columns.push(col)
  }

  const coveredKeys = new Set()
  for (const story of [leadStory, ...columns]) {
    for (const p of story.evidencePaths) coveredKeys.add(normalizeRelKey(p))
  }
  for (let i = 0; i < approvedTopics.length; i += 1) {
    const t = approvedTopics[i]
    const targetStory = i === 0 ? leadStory : columns[i - 1] || leadStory
    for (const reqP of Array.isArray(t.filePaths) ? t.filePaths : []) {
      const k = normalizeRelKey(reqP)
      if (!k || coveredKeys.has(k)) continue
      const real = validPathMap.get(k)
      if (!real) continue
      if (targetStory.evidencePaths.length < GAZETTE_SPEC_LIMITS.maxEvidencePathsPerStory) {
        targetStory.evidencePaths.push(real)
      } else {
        targetStory.evidencePaths[targetStory.evidencePaths.length - 1] = real
      }
      coveredKeys.add(k)
    }
  }

  const rawBriefs = Array.isArray(parsed.briefs) ? parsed.briefs : []
  const briefs = []
  for (const b of rawBriefs) {
    if (briefs.length >= GAZETTE_SPEC_LIMITS.maxBriefs) break
    if (!b || typeof b !== 'object') continue
    const title = clipStr(b.title, GAZETTE_SPEC_LIMITS.maxBriefTitleChars)
    const text = sanitizeInlineDiffTokens(
      clipAtSentenceBoundary(b.text || b.summary, GAZETTE_SPEC_LIMITS.maxBriefTextChars),
      { validPathMap, validCommitMap, warnings },
    )
    if (!text) continue
    briefs.push({
      title: title || '快讯',
      text,
      evidencePaths: sanitizeEvidencePaths(b.evidencePaths, []).slice(0, 3),
      evidenceCommits: sanitizeEvidenceCommits(b.evidenceCommits, []).slice(0, 2),
    })
  }

  const selectionMode =
    ctx.selectionMode === 'commits' || parsed.selectionMode === 'commits'
      ? 'commits'
      : ctx.selectionMode === 'folder' || parsed.selectionMode === 'folder'
        ? 'folder'
        : ''
  const selectedCommits = sanitizeEvidenceCommits(
    Array.isArray(ctx.selectedCommits) ? ctx.selectedCommits : parsed.selectedCommits,
    [],
  )

  const mastheadTitle =
    clipStr(ctx.mastheadTitle || parsed.mastheadTitle, GAZETTE_SPEC_LIMITS.maxMastheadChars) || '《棱镜专属报道》'
  const editionSummary = clipAtSentenceBoundary(
    parsed.editionSummary || leadStory.deck || leadStory.punchline || '',
    GAZETTE_SPEC_LIMITS.maxEditionSummaryChars,
  )
  warnings.push(...detectAiStyleWarnings([leadStory, ...columns]))

  return {
    ok: true,
    spec: {
      schemaVersion: GAZETTE_SPEC_LIMITS.schemaVersion,
      lensId: 'gazette',
      voiceStyle,
      mastheadTitle,
      editionSummary,
      narrativeStance: defaultStance,
      toneStyle: voiceStyle,
      ...(selectionMode ? { selectionMode } : {}),
      ...(selectedCommits.length > 0 ? { selectedCommits } : {}),
      leadStory,
      columns,
      briefs,
    },
    warnings,
  }
}

function isUnsafePathString(raw) {
  const s = String(raw || '').trim()
  if (!s) return true
  if (s.includes('\0') || hasParentTraversalSegment(s)) return true
  if (/^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('/') || s.startsWith('\\')) return true
  if (isSensitiveRelPath(s)) return true
  return false
}

function sanitizeEditorialNotes(raw, { validPathMap = null, validCommitMap = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const centralQuestion = clipStr(raw.centralQuestion, 120)
  const coreTension = clipStr(raw.coreTension, 180)
  const hasPathAllowlist = validPathMap instanceof Map && validPathMap.size > 0
  const hasCommitAllowlist = validCommitMap instanceof Map && validCommitMap.size > 0
  const investigatedSources = []
  const seenSources = new Set()
  for (const rawItem of Array.isArray(raw.investigatedSources) ? raw.investigatedSources : []) {
    if (investigatedSources.length >= 12) break
    const cleaned = clipStr(rawItem, 140)
    if (!cleaned || isUnsafePathString(cleaned)) continue
    const key = normalizeRelKey(cleaned)
    const shaKey = cleaned.toLowerCase()
    if (hasPathAllowlist || hasCommitAllowlist) {
      const matchedPath = hasPathAllowlist ? validPathMap.get(key) : ''
      const matchedCommit = !matchedPath && hasCommitAllowlist ? validCommitMap.get(shaKey) : ''
      const resolved = matchedPath || matchedCommit
      if (!resolved) continue
      const dedupeKey = resolved.toLowerCase()
      if (seenSources.has(dedupeKey)) continue
      seenSources.add(dedupeKey)
      investigatedSources.push(resolved)
    } else if (!seenSources.has(shaKey)) {
      seenSources.add(shaKey)
      investigatedSources.push(cleaned)
    }
  }
  const rounds = Math.max(0, Math.min(5, Math.round(Number(raw.rounds) || 0)))
  const rawVerdict = String(raw.verdict || '')
    .trim()
    .toLowerCase()
  const verdict = ['approve', 'revise', 'fast'].includes(rawVerdict) ? rawVerdict : ''
  const revisionSummary = clipStr(raw.revisionSummary, 220)
  const revisionHistory = (Array.isArray(raw.revisionHistory) ? raw.revisionHistory : [])
    .map((s) => clipStr(s, 160))
    .filter(Boolean)
    .slice(0, 4)
  const degradedNotice = clipStr(raw.degradedNotice, 160)
  if (
    !centralQuestion &&
    !coreTension &&
    investigatedSources.length === 0 &&
    !revisionSummary &&
    !verdict &&
    !degradedNotice
  ) {
    return null
  }
  return {
    ...(centralQuestion ? { centralQuestion } : {}),
    ...(coreTension ? { coreTension } : {}),
    ...(investigatedSources.length > 0 ? { investigatedSources } : {}),
    rounds,
    ...(verdict ? { verdict } : {}),
    ...(revisionSummary ? { revisionSummary } : {}),
    ...(revisionHistory.length > 0 ? { revisionHistory } : {}),
    ...(degradedNotice ? { degradedNotice } : {}),
  }
}

/**
 * Validate and repair Newsroom Step 2A Investigative Reporter Dossier.
 * Supports graceful plain-text degradation when the reporter timed out or replied outside strict JSON.
 */
export function validateAndRepairReportingDossier(rawOutput, ctx = {}) {
  const warnings = []
  const fallbackQuestion = clipStr(ctx.fallbackQuestion || '', 100)
  const validPathMap = new Map()
  for (const rel of Array.isArray(ctx.validRelPaths) ? ctx.validRelPaths : []) {
    const clean = String(rel || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
    if (clean) validPathMap.set(clean.toLowerCase(), clean)
  }
  const validCommitMap = new Map()
  for (const sha of Array.isArray(ctx.validCommitHashes) ? ctx.validCommitHashes : []) {
    const clean = String(sha || '').trim()
    if (clean) {
      validCommitMap.set(clean.toLowerCase(), clean)
      if (clean.length >= 7) validCommitMap.set(clean.slice(0, 7).toLowerCase(), clean)
    }
  }

  const parsed =
    rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)
      ? rawOutput
      : extractJsonObjectFromModelText(rawOutput, { scorer: scoreDossierObject })

  if (!parsed || typeof parsed !== 'object') {
    const rawText = typeof rawOutput === 'string' ? rawOutput.trim() : ''
    if (!rawText) {
      return { ok: false, dossier: null, degraded: true, warnings: ['采访底稿为空'] }
    }
    const snippet = clipAtSentenceBoundary(rawText, 1200)
    warnings.push('记者采风未输出标准 JSON，已自动提取文字底稿降级成稿')
    return {
      ok: true,
      degraded: true,
      dossier: {
        centralQuestion: fallbackQuestion,
        coreTension: '',
        openingHook: '',
        keyFindings: [clipAtSentenceBoundary(rawText, 240)],
        concreteEvidence: [],
        backgroundContext: snippet,
        limitationsOrCosts: '',
        visualRecommendations: [],
        avoidTangents: [],
        investigatedFiles: [],
        investigatedCommits: [],
      },
      warnings,
    }
  }

  const investigatedFiles = []
  const seenFiles = new Set()
  for (const rawP of Array.isArray(parsed.investigatedFiles) ? parsed.investigatedFiles : []) {
    if (isUnsafePathString(rawP)) continue
    const key = normalizeRelKey(rawP)
    if (!key || seenFiles.has(key)) continue
    if (validPathMap.size > 0) {
      const real = validPathMap.get(key)
      if (!real || isSensitiveRelPath(real)) {
        warnings.push(`已剔除采访底稿幻觉路径: ${rawP}`)
        continue
      }
      seenFiles.add(key)
      investigatedFiles.push(real)
    } else {
      seenFiles.add(key)
      investigatedFiles.push(String(rawP).trim())
    }
    if (investigatedFiles.length >= 12) break
  }

  const investigatedCommits = []
  const seenCommits = new Set()
  for (const rawSha of Array.isArray(parsed.investigatedCommits) ? parsed.investigatedCommits : []) {
    const shaKey = String(rawSha || '')
      .trim()
      .toLowerCase()
    if (!shaKey) continue
    if (validCommitMap.size > 0) {
      const real = validCommitMap.get(shaKey)
      if (!real || seenCommits.has(real.toLowerCase())) continue
      seenCommits.add(real.toLowerCase())
      investigatedCommits.push(real)
    } else if (!seenCommits.has(shaKey)) {
      seenCommits.add(shaKey)
      investigatedCommits.push(String(rawSha).trim())
    }
    if (investigatedCommits.length >= 8) break
  }

  const concreteEvidence = []
  for (const ev of Array.isArray(parsed.concreteEvidence) ? parsed.concreteEvidence : []) {
    if (!ev || typeof ev !== 'object') continue
    const fact = clipAtSentenceBoundary(ev.fact || ev.detail || '', 260)
    if (!fact) continue
    const rawSrc = clipStr(ev.source || '', 120)
    const srcKey = normalizeRelKey(rawSrc)
    const resolvedSrc =
      validPathMap.get(srcKey) || validCommitMap.get(rawSrc.toLowerCase()) || (isUnsafePathString(rawSrc) ? '' : rawSrc)
    const page = Number.isFinite(Number(ev.page)) && Number(ev.page) > 0 ? Math.round(Number(ev.page)) : 0
    concreteEvidence.push({ source: resolvedSrc, fact, ...(page > 0 ? { page } : {}) })
    if (concreteEvidence.length >= 16) break
  }

  return {
    ok: true,
    degraded: false,
    dossier: {
      centralQuestion: clipStr(parsed.centralQuestion || fallbackQuestion, 100),
      coreTension: clipAtSentenceBoundary(parsed.coreTension || '', 200),
      openingHook: clipAtSentenceBoundary(parsed.openingHook || '', 240),
      keyFindings: (Array.isArray(parsed.keyFindings) ? parsed.keyFindings : [])
        .map((s) => clipAtSentenceBoundary(s, 220))
        .filter(Boolean)
        .slice(0, 8),
      concreteEvidence,
      backgroundContext: clipAtSentenceBoundary(parsed.backgroundContext || '', 600),
      limitationsOrCosts: clipAtSentenceBoundary(parsed.limitationsOrCosts || '', 320),
      visualRecommendations: (Array.isArray(parsed.visualRecommendations) ? parsed.visualRecommendations : [])
        .map((s) => clipStr(s, 140))
        .filter(Boolean)
        .slice(0, 6),
      avoidTangents: (Array.isArray(parsed.avoidTangents) ? parsed.avoidTangents : [])
        .map((s) => clipStr(s, 120))
        .filter(Boolean)
        .slice(0, 6),
      investigatedFiles,
      investigatedCommits,
    },
    warnings,
  }
}

/**
 * Validate and repair Newsroom Step 2B Single-Story Writer output.
 * Reuses the full `validateAndRepairGazetteSpec` block/figure/widget/anti-hallucination guard.
 */
export function validateAndRepairSingleStory(rawOutput, ctx = {}) {
  const parsed =
    rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)
      ? rawOutput
      : extractJsonObjectFromModelText(rawOutput, { scorer: scoreStoryObject })
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, story: null, warnings: ['单篇撰稿未返回合法 JSON 对象'], aiWarnings: [] }
  }
  const rawStory =
    parsed.leadStory && typeof parsed.leadStory === 'object' && !Array.isArray(parsed.leadStory)
      ? parsed.leadStory
      : parsed
  const isLead = ctx.isLead !== false
  const topicHint = ctx.topicHint || null
  const wrapper = isLead
    ? {
        schemaVersion: 2,
        lensId: 'gazette',
        voiceStyle: ctx.voiceStyle || 'feature',
        mastheadTitle: ctx.mastheadTitle || '《单篇审校》',
        editionSummary: '',
        leadStory: rawStory,
        columns: [],
        briefs: [],
      }
    : {
        schemaVersion: 2,
        lensId: 'gazette',
        voiceStyle: ctx.voiceStyle || 'feature',
        mastheadTitle: ctx.mastheadTitle || '《单篇审校》',
        editionSummary: '',
        leadStory: { headline: '__placeholder__', blocks: [{ type: 'paragraph', text: '__placeholder__' }] },
        columns: [rawStory],
        briefs: [],
      }

  const guarded = validateAndRepairGazetteSpec(wrapper, {
    approvedTopics: isLead
      ? topicHint
        ? [topicHint]
        : []
      : [{ id: '__ph__', title: '__placeholder__', filePaths: [] }].concat(topicHint ? [topicHint] : []),
    validRelPaths: ctx.validRelPaths || [],
    fileByRelKey: ctx.fileByRelKey,
    stagedReadSet: ctx.stagedReadSet || new Set(),
    validCommitHashes: ctx.validCommitHashes || [],
    docPageCounts: ctx.docPageCounts,
    mastheadTitle: ctx.mastheadTitle || '《单篇审校》',
    narrativeStance: ctx.narrativeStance || 'independent',
    voiceStyle: ctx.voiceStyle || 'feature',
    allowInteractiveWidgets: Boolean(ctx.allowInteractiveWidgets),
    ...(Number.isFinite(Number(ctx.maxRealFigures)) ? { maxRealFiguresPerStory: Number(ctx.maxRealFigures) } : {}),
  })

  if (!guarded.ok || !guarded.spec) {
    return { ok: false, story: null, warnings: guarded.warnings || ['单篇内容校验失败'], aiWarnings: [] }
  }
  const story = isLead ? guarded.spec.leadStory : guarded.spec.columns[0]
  if (!story) {
    return { ok: false, story: null, warnings: guarded.warnings.concat('单篇专栏正文解析为空'), aiWarnings: [] }
  }
  const aiWarnings = detectAiStyleWarnings([story])
  return {
    ok: true,
    story,
    warnings: guarded.warnings.filter((w) => !w.includes('AI 味')),
    aiWarnings,
  }
}

const CHIEF_EDITOR_SCORE_KEYS = Object.freeze([
  'centralQuestionClarity',
  'narrativeCoherence',
  'concreteImpression',
  'antiSlopCleanliness',
  'visualEvidenceAlignment',
])

/**
 * Validate and repair Newsroom Step 2C Chief Editor Review verdict.
 * Enforces deterministic rubric override: any score <= 3 forces `verdict = 'revise'`.
 */
export function validateAndRepairChiefEditorReview(rawOutput, ctx = {}) {
  const warnings = []
  const parsed =
    rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)
      ? rawOutput
      : extractJsonObjectFromModelText(rawOutput, { scorer: scoreReviewObject })
  if (!parsed || typeof parsed !== 'object') {
    warnings.push('终审主编返回格式异常，已安全放行当前成稿')
    return {
      ok: false,
      review: {
        verdict: 'approve',
        scores: {},
        needMoreReporting: false,
        followUpQuestions: [],
        revisionDirectives: [],
        summary: '终审响应解析异常，已按程序质检放行。',
      },
      warnings,
    }
  }

  const scores = {}
  let hasLowScore = false
  const rawScores =
    parsed.scores && typeof parsed.scores === 'object' && !Array.isArray(parsed.scores) ? parsed.scores : {}
  for (const key of CHIEF_EDITOR_SCORE_KEYS) {
    const val = Number(rawScores[key])
    if (Number.isFinite(val) && val >= 1 && val <= 5) {
      const clamped = Math.round(val)
      scores[key] = clamped
      if (clamped <= 3) hasLowScore = true
    }
  }

  const rawVerdict = String(parsed.verdict || '')
    .trim()
    .toLowerCase()
  const aiWarnings = Array.isArray(ctx.aiWarnings) ? ctx.aiWarnings : []
  let verdict =
    rawVerdict === 'revise'
      ? 'revise'
      : rawVerdict === 'approve'
        ? 'approve'
        : aiWarnings.length > 0
          ? 'revise'
          : 'approve'
  if (hasLowScore) verdict = 'revise'

  const followUpQuestions = (Array.isArray(parsed.followUpQuestions) ? parsed.followUpQuestions : [])
    .map((q) => clipStr(q, 140))
    .filter(Boolean)
    .slice(0, 3)
  const needMoreReporting = Boolean(parsed.needMoreReporting && followUpQuestions.length > 0)

  const revisionDirectives = (Array.isArray(parsed.revisionDirectives) ? parsed.revisionDirectives : [])
    .map((d) => clipStr(d, 200))
    .filter(Boolean)
    .slice(0, 5)
  const summary = clipStr(parsed.summary || '', 140)
  if (verdict === 'revise' && revisionDirectives.length === 0) {
    if (aiWarnings.length > 0) {
      revisionDirectives.push(`清除程序质检检出的 AI 腔表达：${aiWarnings.slice(0, 2).join('；')}`)
    }
    if (summary) {
      revisionDirectives.push(`请严格按主编评语重写薄弱段落：${summary}`)
    } else {
      revisionDirectives.push('请紧扣单一核心问题重写叙事衔接偏弱的段落，补入具体细节与证据。')
    }
  }

  return {
    ok: true,
    review: {
      verdict,
      scores,
      needMoreReporting,
      followUpQuestions,
      revisionDirectives,
      summary: summary || (verdict === 'approve' ? '终审通过，准予出刊。' : '存在可读性薄弱项，退回精修。'),
    },
    warnings,
  }
}

const VALID_FACT_CHECK_DIMENSIONS = new Set([
  'unitsAndNumbers',
  'apiAndRuntimeSemantics',
  'quoteAndDiffFidelity',
  'causalConsistency',
  'changeMotivationAndContext',
])

export function scoreFactCheckObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return -1
  let score = 0
  if (typeof obj.verdict === 'string') score += 8
  if (Array.isArray(obj.blockers)) score += 10
  if (Array.isArray(obj.checkedClaims)) score += 6
  if (typeof obj.summary === 'string') score += 4
  return score
}

function sanitizeFactCheckNotes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rawVerdict = String(raw.verdict || '')
    .trim()
    .toLowerCase()
  const verdict = ['approve', 'revise', 'degraded', 'skipped'].includes(rawVerdict) ? rawVerdict : ''
  const summary = clipStr(raw.summary || '', 220)
  const rounds = Math.max(0, Math.min(5, Math.round(Number(raw.rounds) || 0)))
  const blockers = (Array.isArray(raw.blockers) ? raw.blockers : [])
    .filter((b) => b && typeof b === 'object')
    .slice(0, 8)
    .map((b) => {
      const dim = String(b.dimension || '').trim()
      return {
        dimension: VALID_FACT_CHECK_DIMENSIONS.has(dim) ? dim : 'unitsAndNumbers',
        claim: clipStr(b.claim || '', 180),
        reality: clipStr(b.reality || '', 200),
        fixInstruction: clipStr(b.fixInstruction || b.fix || '', 200),
      }
    })
    .filter((b) => b.claim || b.reality || b.fixInstruction)
  const warnings = (Array.isArray(raw.warnings) ? raw.warnings : [])
    .map((w) => clipStr(w, 160))
    .filter(Boolean)
    .slice(0, 6)
  const checkedClaims = (Array.isArray(raw.checkedClaims) ? raw.checkedClaims : [])
    .filter((c) => c && typeof c === 'object')
    .slice(0, 12)
    .map((c) => {
      const rawStatus = String(c.status || '')
        .trim()
        .toLowerCase()
      const status = ['verified', 'corrected', 'refuted'].includes(rawStatus) ? rawStatus : 'verified'
      return {
        claim: clipStr(c.claim || '', 180),
        status,
        source: clipStr(c.source || '', 120),
      }
    })
    .filter((c) => c.claim)
  const resolvedBlockers = (Array.isArray(raw.resolvedBlockers) ? raw.resolvedBlockers : [])
    .map((s) => clipStr(s, 180))
    .filter(Boolean)
    .slice(0, 8)
  if (
    !verdict &&
    !summary &&
    blockers.length === 0 &&
    warnings.length === 0 &&
    checkedClaims.length === 0 &&
    resolvedBlockers.length === 0
  ) {
    return null
  }
  return {
    ...(verdict ? { verdict } : {}),
    ...(summary ? { summary } : {}),
    rounds,
    ...(blockers.length > 0 ? { blockers } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(checkedClaims.length > 0 ? { checkedClaims } : {}),
    ...(resolvedBlockers.length > 0 ? { resolvedBlockers } : {}),
  }
}

/**
 * Validate and repair Newsroom Step 2C independent read-only Fact-Checker output.
 * Deterministic hard gate: ANY blocker forces `verdict = 'revise'`.
 */
export function validateAndRepairFactCheckResult(rawOutput) {
  const warnings = []
  const parsed =
    rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)
      ? rawOutput
      : extractJsonObjectFromModelText(rawOutput, { scorer: scoreFactCheckObject })
  if (!parsed || typeof parsed !== 'object' || scoreFactCheckObject(parsed) <= 0) {
    warnings.push('独立事实核查官返回格式异常，已安全放行并记录降级标记')
    return {
      ok: false,
      degraded: true,
      factCheck: {
        verdict: 'degraded',
        summary: '事实核查响应解析异常，已按既有程序质检放行。',
        blockers: [],
        warnings: ['事实核查官输出未包含标准 JSON'],
        checkedClaims: [],
      },
      warnings,
    }
  }
  const normalized = sanitizeFactCheckNotes(parsed) || {
    verdict: 'approve',
    summary: '',
    rounds: 0,
  }
  const blockers = Array.isArray(normalized.blockers) ? normalized.blockers : []
  const rawVerdict = String(parsed.verdict || '')
    .trim()
    .toLowerCase()
  const verdict = blockers.length > 0 ? 'revise' : rawVerdict === 'revise' ? 'revise' : 'approve'
  return {
    ok: true,
    degraded: false,
    factCheck: {
      verdict,
      summary:
        normalized.summary ||
        (verdict === 'approve'
          ? '独立事实核查通过，关键数值、语义与代码引用与源码一致。'
          : `检出 ${blockers.length} 项事实硬伤，需退回修订。`),
      blockers,
      warnings: Array.isArray(normalized.warnings) ? normalized.warnings : [],
      checkedClaims: Array.isArray(normalized.checkedClaims) ? normalized.checkedClaims : [],
    },
    warnings,
  }
}

/**
 * Deterministic Host verbatim code hydration pass.
 * Walks every `type: 'code'` block across a story or full Gazette spec, unconditionally
 * replaces `snippet` with the verbatim 1-based line slice from disk or `git show <commit>:<path>`,
 * stamps `verifiedSource: true`, and collects unverified blocks so the Writer rewrite loop fixes them.
 */
export async function hydrateAndVerifyCodeBlocks(specOrStory, ctx = {}) {
  const readLineRange = typeof ctx.readLineRange === 'function' ? ctx.readLineRange : null
  if (!specOrStory || typeof specOrStory !== 'object' || !readLineRange) {
    return { hydratedCount: 0, unverifiedBlocks: [], warnings: [] }
  }
  const validPathMap = new Map()
  for (const rel of Array.isArray(ctx.validRelPaths) ? ctx.validRelPaths : []) {
    const clean = String(rel || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
    if (clean) validPathMap.set(clean.toLowerCase(), clean)
  }
  const defaultCommit = String(ctx.defaultCommit || '').trim()
  const defaultFromCommit = String(ctx.defaultFromCommit || '').trim()
  const defaultToCommit = String(ctx.defaultToCommit || '').trim()

  const stories = Array.isArray(specOrStory.blocks)
    ? [specOrStory]
    : []
        .concat(specOrStory.leadStory ? [specOrStory.leadStory] : [])
        .concat(Array.isArray(specOrStory.columns) ? specOrStory.columns : [])

  let hydratedCount = 0
  const unverifiedBlocks = []
  const warnings = []

  for (const story of stories) {
    if (!story || !Array.isArray(story.blocks)) continue
    for (let i = 0; i < story.blocks.length; i += 1) {
      const blk = story.blocks[i]
      if (!blk || blk.type !== 'code') continue
      const rawPath = String(blk.path || '').trim()
      const key = normalizeRelKey(rawPath)
      const realPath = validPathMap.size > 0 ? validPathMap.get(key) || '' : rawPath
      const startLine = Math.max(0, Math.floor(Number(blk.startLine) || 0))
      const rawEnd = Math.max(0, Math.floor(Number(blk.endLine) || 0))
      if (!realPath) {
        blk.verifiedSource = false
        const reason = rawPath ? `代码块路径未命中仓库清单: ${rawPath}` : '代码块缺少真实文件 path'
        unverifiedBlocks.push({ blockIndex: i, path: rawPath, startLine, endLine: rawEnd, reason })
        warnings.push(reason)
        continue
      }
      blk.path = realPath
      if (startLine < 1) {
        blk.verifiedSource = false
        const reason = `代码块 ${realPath} 缺少真实起始行号 startLine（无法从源码逐行水合）`
        unverifiedBlocks.push({ blockIndex: i, path: realPath, startLine: 0, endLine: 0, reason })
        warnings.push(reason)
        continue
      }
      const requestedEnd =
        rawEnd >= startLine
          ? Math.min(rawEnd, startLine + GAZETTE_SPEC_LIMITS.maxCodeLines - 1)
          : startLine + Math.min(18, GAZETTE_SPEC_LIMITS.maxCodeLines) - 1
      let res = null
      try {
        res = await readLineRange({
          relPath: realPath,
          startLine,
          endLine: requestedEnd,
          commit: String(blk.commit || defaultCommit || '').trim(),
          maxLines: GAZETTE_SPEC_LIMITS.maxCodeLines,
        })
      } catch (err) {
        res = { ok: false, error: err && err.message ? err.message : 'read-line-range-failed' }
      }
      if (!res || !res.ok || !res.snippet) {
        blk.verifiedSource = false
        const detail = (res && res.error) || '源码行范围读取失败'
        const reason = `代码块 ${realPath} L${startLine}-L${requestedEnd} 无法核实原文 (${detail})`
        unverifiedBlocks.push({ blockIndex: i, path: realPath, startLine, endLine: requestedEnd, reason })
        warnings.push(reason)
        continue
      }
      // Deterministically overwrite model text with exact verbatim source lines
      blk.snippet = res.snippet
      blk.startLine = res.startLine
      blk.endLine = res.endLine
      blk.verifiedSource = true
      if (!blk.commit && defaultCommit) blk.commit = defaultCommit
      if (!blk.fromCommit && defaultFromCommit && defaultToCommit && defaultFromCommit !== defaultToCommit) {
        blk.fromCommit = defaultFromCommit
        blk.toCommit = defaultToCommit
      }
      if (Array.isArray(blk.highlightLines) && blk.highlightLines.length > 0) {
        const lineCount = Math.max(1, res.endLine - res.startLine + 1)
        const mapped =
          res.startLine > 1 && blk.highlightLines.every((n) => n >= 1 && n <= lineCount && n < res.startLine)
            ? blk.highlightLines.map((n) => res.startLine + n - 1)
            : blk.highlightLines
        const clamped = mapped.filter((n) => n >= res.startLine && n <= res.endLine).slice(0, 6)
        if (clamped.length > 0) blk.highlightLines = clamped
        else delete blk.highlightLines
      }
      hydratedCount += 1
    }
  }

  return { hydratedCount, unverifiedBlocks, warnings }
}

/**
 * Pure client-side state helpers for M9.8 Prism:
 * - Symmetric `createLensRegistry()` (multi-spectrum descriptor table)
 * - Client-side preflight tree selection & real-time token budget estimate
 *   matching Host `resolveEffectiveSelection` semantics identically
 * - Timeline bucket filtering & >10 bulk collapse (with optional memo cache)
 * - Cross-directory Prism persistence rule (`shouldStayInPrismOnNavigate`)
 * - Real token ledger sorting/filtering & CSV/Markdown export (null => '—')
 *
 * Zero module-level mutable state.
 */

export const DEFAULT_BUCKET_VISIBLE = 10
export const DEFAULT_TOKEN_BUDGET_LIMIT = 32000
export const DEFAULT_MAX_IMAGES = 3
export const MAX_TEXT_READ_BYTES = 128 * 1024

export const PRISM_BUCKET_ORDER = Object.freeze(['today', 'week', 'month', 'earlier'])
export const PRISM_BUCKET_LABELS = Object.freeze({
  today: '今天',
  week: '近 7 天',
  month: '近 30 天',
  earlier: '更早',
})

export const PRISM_FALLBACK_EFFORTS = Object.freeze([
  Object.freeze({ id: 'off', name: '关闭思考 (off)' }),
  Object.freeze({ id: 'low', name: '低 (low)' }),
  Object.freeze({ id: 'medium', name: '中 (medium)' }),
  Object.freeze({ id: 'high', name: '高 (high)' }),
])

export function parsePrismModelSpec(raw) {
  const text = String(raw == null ? '' : raw).trim()
  if (!text) return { modelValue: '', effort: '' }
  const atIdx = text.lastIndexOf('@')
  if (atIdx > 0 && atIdx < text.length - 1) {
    return {
      modelValue: text.slice(0, atIdx).trim(),
      effort: text.slice(atIdx + 1).trim(),
    }
  }
  return { modelValue: text, effort: '' }
}

export function formatPrismModelSpec(modelValue, effort = '') {
  const base = String(modelValue == null ? '' : modelValue).trim()
  if (!base) return ''
  const eff = String(effort == null ? '' : effort).trim()
  return eff ? `${base}@${eff}` : base
}

export function describePrismModelSpec(spec, models = [], emptyLabel = '默认 · 自动匹配 Flash 低思考') {
  const parsed = parsePrismModelSpec(spec)
  if (!parsed.modelValue) return emptyLabel
  const list = Array.isArray(models) ? models : []
  const matched = list.find((m) => m && (m.value || m.id) === parsed.modelValue)
  const modelName = matched
    ? matched.label || matched.name || matched.model || parsed.modelValue
    : parsed.modelValue.split('::').pop() || parsed.modelValue
  if (!parsed.effort) return `${modelName} · 默认最低思考`
  const efforts =
    matched && Array.isArray(matched.efforts) && matched.efforts.length > 0 ? matched.efforts : PRISM_FALLBACK_EFFORTS
  const effObj = efforts.find((e) => (typeof e === 'string' ? e : e && e.id) === parsed.effort)
  const effLabel = effObj ? (typeof effObj === 'string' ? effObj : effObj.name || effObj.id) : parsed.effort
  return `${modelName} · ${effLabel}`
}

export function normalizePrismClientKey(value) {
  let text = String(value == null ? '' : value)
    .trim()
    .replace(/^\\\\\?\\/, '')
  if (!text) return ''
  text = text.replace(/\\/g, '/').replace(/\/+/g, '/')
  while (text.length > 1 && text.endsWith('/')) {
    if (/^[a-zA-Z]:\/$/.test(text)) break
    text = text.slice(0, -1)
  }
  return text.toLowerCase()
}

function normalizeRelKey(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase()
}

export const DEFAULT_SPECTRUM_SLOTS = Object.freeze([
  Object.freeze({ color: '#fb7185', rgb: '251, 113, 133', bandStart: 0.0, bandEnd: 0.2 }),
  Object.freeze({ color: '#fb923c', rgb: '251, 146, 60', bandStart: 0.2, bandEnd: 0.4 }),
  Object.freeze({ color: '#34d399', rgb: '52, 211, 153', bandStart: 0.4, bandEnd: 0.6 }),
  Object.freeze({ color: '#38bdf8', rgb: '56, 189, 248', bandStart: 0.6, bandEnd: 0.8 }),
  Object.freeze({ color: '#a78bfa', rgb: '167, 139, 250', bandStart: 0.8, bandEnd: 1.0 }),
])

export const DEFAULT_BRIEFING_LENS = Object.freeze({
  id: 'briefing',
  title: '目录简报',
  icon: '△',
  color: '#fb7185',
  rgb: '251, 113, 133',
  bandStart: 0.0,
  bandEnd: 0.2,
  order: 10,
})

export const DEFAULT_GAZETTE_LENS = Object.freeze({
  id: 'gazette',
  title: '专属报道',
  icon: '🗞',
  color: '#fb923c',
  rgb: '251, 146, 60',
  bandStart: 0.2,
  bandEnd: 0.4,
  order: 20,
})

export const GAZETTE_STANCE_OPTIONS = Object.freeze([
  Object.freeze({ id: 'independent', label: '独立/第三方报道', desc: '客观调查、重事实与证据链' }),
  Object.freeze({ id: 'communicative', label: '传播性报道', desc: '提炼成果价值与亮点传播' }),
  Object.freeze({ id: 'commentary', label: '评论性报道', desc: '剖析架构/学术取舍与演进研判' }),
])

export const GAZETTE_VOICE_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'auto',
    label: '自动按目录匹配',
    badge: '智能匹配',
    desc: '主编依目录基因自动推荐最契合的标杆刊物文风',
    widgetsDefaultOn: false,
  }),
  Object.freeze({
    id: 'feature',
    label: '深度特写',
    badge: 'NYT / Guardian',
    desc: '微观冷开场 + Nut Graf 宏观拉远，黄金行宽杂志特稿',
    widgetsDefaultOn: false,
  }),
  Object.freeze({
    id: 'economist',
    label: '锐评周刊',
    badge: 'The Economist',
    desc: '零寒暄直击矛盾、干幽默收束、标志性猩红顶线数据图',
    widgetsDefaultOn: false,
  }),
  Object.freeze({
    id: 'sciam',
    label: '科学画报',
    badge: 'Scientific American',
    desc: '生活类比剥离术语、机制剖面图解与诚实局限边界框',
    widgetsDefaultOn: true,
  }),
  Object.freeze({
    id: '3b1b',
    label: '直觉课',
    badge: '3Blue1Brown',
    desc: '暗夜黑板剧场、直觉先于形式化、Pause & Ponder 与离线交互演示',
    widgetsDefaultOn: true,
  }),
  Object.freeze({
    id: 'engblog',
    label: '工程深潜',
    badge: 'Engineering Blog',
    desc: 'Stripe/Cloudflare 侦探式排查、Shiki 高亮代码与 Trade-offs 决策卡',
    widgetsDefaultOn: true,
  }),
  Object.freeze({
    id: 'nature',
    label: '学术通讯',
    badge: 'Nature Comm.',
    desc: 'Standfirst 导读、News & Views 双栏、In Brief 与上标编号文献联动',
    widgetsDefaultOn: false,
  }),
  Object.freeze({
    id: 'poster',
    label: '学术路演海报',
    badge: 'BetterPoster 2.0',
    desc: '3 秒核心大字断言 C 位展板、图大字少、底部资料快捷卡',
    widgetsDefaultOn: false,
  }),
])

export const GAZETTE_TONE_OPTIONS = GAZETTE_VOICE_OPTIONS

export const GAZETTE_ARC_OPTIONS = Object.freeze([
  Object.freeze({ id: 'auto', label: '跟随文风默认' }),
  Object.freeze({ id: 'micro-to-macro', label: '微观细节 → 宏观格局' }),
  Object.freeze({ id: 'macro-to-micro', label: '宏观判断 → 微观实证' }),
  Object.freeze({ id: 'intuition-first', label: '直觉困境 → 顿悟形式化' }),
  Object.freeze({ id: 'diagnostic', label: '故障现场 → 排查 → 第一性原理' }),
  Object.freeze({ id: 'assertion-first', label: '硬核断言先行 → 视觉证据' }),
])

const LEGACY_CLIENT_VOICE_MAP = Object.freeze({
  professional: 'economist',
  accessible: 'auto',
  relaxed: 'feature',
})

export function normalizeClientGazetteVoice(raw, fallback = 'auto') {
  const clean = String(raw == null ? '' : raw)
    .trim()
    .toLowerCase()
  if (!clean) return fallback
  if (GAZETTE_VOICE_OPTIONS.some((item) => item.id === clean)) return clean
  if (Object.prototype.hasOwnProperty.call(LEGACY_CLIENT_VOICE_MAP, clean)) {
    return LEGACY_CLIENT_VOICE_MAP[clean]
  }
  return fallback
}

export const GAZETTE_CLIENT_FULL_READ_LIMITS = Object.freeze({
  tier1Bytes: 128 * 1024,
  tier2Bytes: 15 * 1024 * 1024,
  tier3Bytes: 10 * 1024 * 1024,
  maxTopicsPerEdition: 4,
  tokenBudgetLimit: 32000,
})

export function formatLensTitle(lensId) {
  const id = String(lensId || 'briefing')
    .trim()
    .toLowerCase()
  if (id === 'gazette') return DEFAULT_GAZETTE_LENS.title
  if (id === 'briefing') return DEFAULT_BRIEFING_LENS.title
  return id || DEFAULT_BRIEFING_LENS.title
}

export function resolveEffectiveLensModelSpec({
  lensId = 'briefing',
  folderConfig = null,
  globalSettings = null,
} = {}) {
  const cleanLens =
    String(lensId || 'briefing')
      .trim()
      .toLowerCase() || 'briefing'
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '')
  return (
    pick(folderConfig && folderConfig.lensModels && folderConfig.lensModels[cleanLens]) ||
    pick(folderConfig && folderConfig.modelSpec) ||
    pick(globalSettings && globalSettings.lensModels && globalSettings.lensModels[cleanLens]) ||
    pick(globalSettings && globalSettings.modelSpec) ||
    ''
  )
}

export function estimatePitchTopicsBudget(topics = [], fileByRelKey = null, limits = GAZETTE_CLIENT_FULL_READ_LIMITS) {
  const list = Array.isArray(topics) ? topics.filter((t) => t && String(t.title || '').trim()) : []
  const lim = Object.assign({}, GAZETTE_CLIENT_FULL_READ_LIMITS, limits || {})
  const maxTopics = Math.max(1, Number(lim.maxTopicsPerEdition) || 4)
  const budgetCap = Math.max(4000, Number(lim.tokenBudgetLimit) || 32000)
  const lookup = (relPath) => {
    const key = normalizeRelKey(relPath)
    if (!key || !fileByRelKey) return null
    if (typeof fileByRelKey.get === 'function') return fileByRelKey.get(key) || fileByRelKey.get(relPath) || null
    return fileByRelKey[relPath] || fileByRelKey[key] || null
  }
  const fileTokens = (meta) => {
    if (!meta) return 800
    const tier = Number(meta.tier) || 1
    const bytes = Math.max(0, Number(meta.sizeBytes) || 0)
    if (tier === 1) return Math.max(60, Math.ceil(Math.min(bytes, lim.tier1Bytes) / 3.5))
    if (tier === 2) return Math.min(8500, 1800 + Math.ceil(bytes / 8192))
    if (tier === 3) return 1200
    return 0
  }

  let totalTokens = 1600
  const seenKeys = new Set()
  const singleTopicOverBudgetIds = []
  for (const topic of list) {
    let soloTokens = 1600
    const soloSeen = new Set()
    for (const p of Array.isArray(topic.filePaths) ? topic.filePaths : []) {
      const k = normalizeRelKey(p)
      if (!k) continue
      const t = fileTokens(lookup(p))
      if (!soloSeen.has(k)) {
        soloSeen.add(k)
        soloTokens += t
      }
      if (!seenKeys.has(k)) {
        seenKeys.add(k)
        totalTokens += t
      }
    }
    const commitTok = (Array.isArray(topic.commitHashes) ? topic.commitHashes.length : 0) * 450
    soloTokens += commitTok
    totalTokens += commitTok
    if (soloTokens > budgetCap) singleTopicOverBudgetIds.push(String(topic.id || topic.title))
  }
  const overTopicLimit = list.length > maxTopics
  const overTokenBudget = totalTokens > budgetCap
  return {
    topicCount: list.length,
    totalTokens,
    overTopicLimit,
    overTokenBudget,
    needsSupplement: overTopicLimit || overTokenBudget,
    singleTopicOverBudgetIds,
  }
}

export function hexToRgbTuple(hex) {
  const raw = String(hex == null ? '' : hex)
    .trim()
    .replace(/^#/, '')
  const clean = raw.length === 3 ? raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2] : raw
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return [251, 113, 133]
  const n = parseInt(clean, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

export function rgbStringFromHex(hex) {
  const [r, g, b] = hexToRgbTuple(hex)
  return `${r}, ${g}, ${b}`
}

/**
 * Resolve a lens descriptor's physical [start, end] angular band in [0, 1]
 * along the visible spectrum fan (0 = top Red ~640nm, 1 = bottom Violet ~420nm).
 */
export function resolveSpectrumBand(lens) {
  if (
    lens &&
    Number.isFinite(Number(lens.bandStart)) &&
    Number.isFinite(Number(lens.bandEnd)) &&
    Number(lens.bandEnd) > Number(lens.bandStart)
  ) {
    return {
      start: Math.max(0, Math.min(1, Number(lens.bandStart))),
      end: Math.max(0, Math.min(1, Number(lens.bandEnd))),
    }
  }
  const [r0, g0, b0] = hexToRgbTuple(lens && lens.color)
  const r = r0 / 255
  const g = g0 / 255
  const b = b0 / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  let hue = 0
  if (d >= 1e-4) {
    if (max === r) hue = ((g - b) / d) % 6
    else if (max === g) hue = (b - r) / d + 2
    else hue = (r - g) / d + 4
    hue = (hue * 60 + 360) % 360
  }
  // Rose/Red (~340..360 or 0..20) maps near 0; Violet (~260..300) maps near 1
  const shifted = hue >= 320 ? hue - 320 : hue + 40
  const center = Math.max(0.1, Math.min(0.9, shifted / 340))
  return { start: Math.max(0, center - 0.1), end: Math.min(1, center + 0.1) }
}

/** Sort lenses strictly in physical visible-spectrum order (Top Red -> Bottom Violet). */
export function sortLensesByVisibleSpectrum(lenses) {
  return (Array.isArray(lenses) ? lenses.slice() : [])
    .filter((item) => item && typeof item === 'object')
    .sort((a, b) => resolveSpectrumBand(a).start - resolveSpectrumBand(b).start)
}

/**
 * Merge adjacent visible-spectrum bands (gap <= 0.035) into continuous wedges
 * while preserving true angular separation between non-adjacent wavelengths.
 */
export function mergeContiguousSpectrumBands(lenses) {
  const sorted = sortLensesByVisibleSpectrum(lenses)
  const groups = []
  for (const lens of sorted) {
    const color = String((lens && lens.color) || '').trim()
    if (!color) continue
    const band = resolveSpectrumBand(lens)
    const prev = groups[groups.length - 1]
    if (prev && band.start <= prev.end + 0.035) {
      prev.end = Math.max(prev.end, band.end)
      prev.items.push({ color, start: band.start, end: band.end })
    } else {
      groups.push({
        start: band.start,
        end: band.end,
        items: [{ color, start: band.start, end: band.end }],
      })
    }
  }
  return groups
}

export const PRISM_EDGE_GLOW_TIMINGS = Object.freeze({
  enterHoldMs: 1200,
  settleHoldMs: 850,
  pulseHoldMs: 580,
  fadeMs: 780,
})

const CURATED_LENS_GLOW_PALETTES = Object.freeze({
  '#fb7185': Object.freeze({ c1: '#fb7185', c2: '#fda4af', c3: '#fb923c', c4: '#f472b6' }),
  '#fb923c': Object.freeze({ c1: '#fb923c', c2: '#fdba74', c3: '#facc15', c4: '#fb7185' }),
  '#34d399': Object.freeze({ c1: '#34d399', c2: '#6ee7b7', c3: '#2dd4bf', c4: '#38bdf8' }),
  '#38bdf8': Object.freeze({ c1: '#38bdf8', c2: '#7dd3fc', c3: '#818cf8', c4: '#2dd4bf' }),
  '#a78bfa': Object.freeze({ c1: '#a78bfa', c2: '#c4b5fd', c3: '#e879f9', c4: '#818cf8' }),
})

function hslToHex(hDeg, sPct, lPct) {
  const h = (((Number(hDeg) || 0) % 360) + 360) % 360
  const s = Math.max(0, Math.min(100, Number(sPct) || 0)) / 100
  const l = Math.max(0, Math.min(100, Number(lPct) || 0)) / 100
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = l - c / 2
  let r = 0
  let g = 0
  let b = 0
  if (h < 60) [r, g, b] = [c, x, 0]
  else if (h < 120) [r, g, b] = [x, c, 0]
  else if (h < 180) [r, g, b] = [0, c, x]
  else if (h < 240) [r, g, b] = [0, x, c]
  else if (h < 300) [r, g, b] = [x, 0, c]
  else [r, g, b] = [c, 0, x]
  const toHex = (v) =>
    Math.round((v + m) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`
}

/**
 * Derive a 4-stop analogous Apple Intelligence glow palette for a lens descriptor
 * (used for AI generating & lens-switch short pulses).
 */
export function deriveLensGlowPalette(lens) {
  const rawColor = String((lens && lens.color) || DEFAULT_BRIEFING_LENS.color)
    .trim()
    .toLowerCase()
  if (CURATED_LENS_GLOW_PALETTES[rawColor]) return CURATED_LENS_GLOW_PALETTES[rawColor]
  const [r0, g0, b0] = hexToRgbTuple(rawColor)
  const r = r0 / 255
  const g = g0 / 255
  const b = b0 / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  const l = (max + min) / 2
  const s = d < 1e-4 ? 0 : d / (1 - Math.abs(2 * l - 1))
  let h = 0
  if (d >= 1e-4) {
    if (max === r) h = ((g - b) / d) % 6
    else if (max === g) h = (b - r) / d + 2
    else h = (r - g) / d + 4
    h = (h * 60 + 360) % 360
  }
  const sat = Math.max(68, Math.min(96, s * 100))
  const lit = Math.max(58, Math.min(72, l * 100))
  return {
    c1: hslToHex(h, sat, lit),
    c2: hslToHex(h + 8, Math.min(98, sat + 4), Math.min(82, lit + 12)),
    c3: hslToHex(h + 26, sat, lit),
    c4: hslToHex(h - 24, sat, lit),
  }
}

/**
 * Resolve the effective edge glow phase & color palette from live canvas state
 * plus timed transition state.
 */
export function resolvePrismEdgeGlowState({ isLoading, isGenerating, timedPhase, timedPalette, timedFadeFrom } = {}) {
  if (isLoading) return { phase: 'loading', palette: 'spectrum', fadeFrom: 'burst' }
  if (isGenerating) return { phase: 'generating', palette: 'lens', fadeFrom: 'pulse' }
  const phase = timedPhase || 'idle'
  const palette = timedPalette || 'spectrum'
  const fadeFrom = timedFadeFrom || (phase === 'pulse' || palette === 'lens' ? 'pulse' : 'burst')
  return { phase, palette, fadeFrom }
}

/**
 * Resolve applied lens descriptors for a given directory path from the Prism store slice.
 */
export function resolveAppliedLensesForPath(targetPath, prismSlice, lensRegistry = null) {
  const key = normalizePrismClientKey(targetPath)
  if (!key) return []
  const slice = prismSlice && typeof prismSlice === 'object' ? prismSlice : {}
  const map =
    slice.appliedLensesByPathKey && typeof slice.appliedLensesByPathKey === 'object'
      ? slice.appliedLensesByPathKey
      : null

  let ids = null
  if (map) {
    if (Array.isArray(map[key])) {
      ids = map[key]
    } else {
      for (const rawKey of Object.keys(map)) {
        if (normalizePrismClientKey(rawKey) === key && Array.isArray(map[rawKey])) {
          ids = map[rawKey]
          break
        }
      }
    }
  }
  if (!ids && shouldStayInPrismOnNavigate(targetPath, slice.configuredPathKeys)) {
    ids = ['briefing']
  }
  if (!Array.isArray(ids) || ids.length === 0) return []

  const seen = new Set()
  const resolved = []
  for (const rawId of ids) {
    const id = String(rawId || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const fromReg = lensRegistry && typeof lensRegistry.get === 'function' ? lensRegistry.get(id) : null
    if (fromReg) {
      resolved.push(fromReg)
    } else if (id === 'briefing') {
      resolved.push(DEFAULT_BRIEFING_LENS)
    } else if (id === 'gazette') {
      resolved.push(DEFAULT_GAZETTE_LENS)
    } else {
      const slot = DEFAULT_SPECTRUM_SLOTS[resolved.length % DEFAULT_SPECTRUM_SLOTS.length]
      resolved.push({
        id,
        title: id,
        icon: '△',
        color: slot.color,
        rgb: slot.rgb,
        bandStart: slot.bandStart,
        bandEnd: slot.bandEnd,
        order: 100 + resolved.length,
      })
    }
  }
  return sortLensesByVisibleSpectrum(resolved)
}

function parentDirPreservingStyle(rawPath) {
  let s = String(rawPath == null ? '' : rawPath).trim()
  if (!s) return ''
  while (s.length > 1 && (s.endsWith('\\') || s.endsWith('/'))) {
    if (/^[a-zA-Z]:[\\/]$/.test(s)) return ''
    s = s.slice(0, -1)
  }
  if (s === '/' || /^[a-zA-Z]:[\\/]?$/.test(s)) return ''
  const idx = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
  if (idx < 0) return ''
  if (idx === 0) return '/'
  const head = s.slice(0, idx)
  if (/^[a-zA-Z]:$/.test(head)) return head + s[idx]
  return head
}

function isPrismPathConfiguredInSlice(targetPath, slice) {
  const key = normalizePrismClientKey(targetPath)
  if (!key || !slice || typeof slice !== 'object') return false
  if (shouldStayInPrismOnNavigate(targetPath, slice.configuredPathKeys)) return true
  const map =
    slice.appliedLensesByPathKey && typeof slice.appliedLensesByPathKey === 'object'
      ? slice.appliedLensesByPathKey
      : null
  if (!map) return false
  if (Array.isArray(map[key]) && map[key].length > 0) return true
  for (const rawKey of Object.keys(map)) {
    if (normalizePrismClientKey(rawKey) === key && Array.isArray(map[rawKey]) && map[rawKey].length > 0) {
      return true
    }
  }
  return false
}

/**
 * Find the nearest configured Prism ancestor directory of `targetPath` (strictly
 * above `targetPath`, preserving `targetPath`'s original casing and separators).
 */
export function findNearestPrismAncestorPath(targetPath, prismSlice) {
  const slice = prismSlice && typeof prismSlice === 'object' ? prismSlice : null
  if (!slice || !targetPath) return ''
  let cur = parentDirPreservingStyle(targetPath)
  let guardSteps = 0
  while (cur && guardSteps < 64) {
    guardSteps += 1
    if (!isDriveRootClientPath(cur) && isPrismPathConfiguredInSlice(cur, slice)) {
      return cur
    }
    const next = parentDirPreservingStyle(cur)
    if (!next || next === cur) break
    cur = next
  }
  return ''
}

/**
 * Resolve the effective Prism target & applied lenses for a window toolbar button:
 * own configured directory wins; otherwise inherits the nearest configured Prism ancestor.
 */
export function resolveToolbarPrismTarget(targetPath, prismSlice, lensRegistry = null) {
  const raw = String(targetPath || '').trim()
  if (!raw) return { isInherited: false, targetPath: '', lenses: [], ownConfigured: false }
  const ownLenses = resolveAppliedLensesForPath(raw, prismSlice, lensRegistry)
  if (ownLenses.length > 0 || isPrismPathConfiguredInSlice(raw, prismSlice)) {
    return {
      isInherited: false,
      targetPath: raw,
      lenses: ownLenses.length > 0 ? ownLenses : [DEFAULT_BRIEFING_LENS],
      ownConfigured: true,
    }
  }
  const ancestorPath = findNearestPrismAncestorPath(raw, prismSlice)
  if (ancestorPath) {
    const ancestorLenses = resolveAppliedLensesForPath(ancestorPath, prismSlice, lensRegistry)
    return {
      isInherited: true,
      targetPath: ancestorPath,
      lenses: ancestorLenses.length > 0 ? ancestorLenses : [DEFAULT_BRIEFING_LENS],
      ownConfigured: false,
    }
  }
  return { isInherited: false, targetPath: raw, lenses: [], ownConfigured: false }
}

/**
 * Symmetric lens registry: built-in `'briefing'` and future spectra both
 * register through this single interface.
 */
export function createLensRegistry() {
  const byId = new Map()
  const listeners = new Set()

  function notify() {
    for (const listener of Array.from(listeners)) {
      try {
        listener()
      } catch {
        /* Subscriber errors must not break registry updates. */
      }
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function register(descriptor) {
    if (!descriptor || typeof descriptor !== 'object' || !descriptor.id) return () => {}
    const id = String(descriptor.id).trim()
    if (!id) return () => {}
    const existing = byId.get(id)
    const fallbackSlot =
      id === 'briefing'
        ? DEFAULT_SPECTRUM_SLOTS[0]
        : DEFAULT_SPECTRUM_SLOTS[
            (existing ? Math.max(0, Array.from(byId.keys()).indexOf(id)) : byId.size) % DEFAULT_SPECTRUM_SLOTS.length
          ]
    const color =
      typeof descriptor.color === 'string' && descriptor.color.trim() ? descriptor.color.trim() : fallbackSlot.color
    const rgb =
      typeof descriptor.rgb === 'string' && descriptor.rgb.trim() ? descriptor.rgb.trim() : rgbStringFromHex(color)
    const hasExplicitBand =
      Number.isFinite(Number(descriptor.bandStart)) &&
      Number.isFinite(Number(descriptor.bandEnd)) &&
      Number(descriptor.bandEnd) > Number(descriptor.bandStart)
    const computedBand = hasExplicitBand
      ? { start: Number(descriptor.bandStart), end: Number(descriptor.bandEnd) }
      : typeof descriptor.color === 'string' && descriptor.color.trim() && id !== 'briefing'
        ? resolveSpectrumBand({ color })
        : { start: fallbackSlot.bandStart, end: fallbackSlot.bandEnd }
    const normalized = {
      id,
      title: String(descriptor.title || id),
      icon: String(descriptor.icon || '△'),
      color,
      rgb,
      bandStart: computedBand.start,
      bandEnd: computedBand.end,
      order: Number.isFinite(Number(descriptor.order)) ? Number(descriptor.order) : 100,
      render: typeof descriptor.render === 'function' ? descriptor.render : () => null,
      emptyState: descriptor.emptyState || null,
    }
    byId.set(id, normalized)
    notify()
    return () => {
      if (byId.get(id) === normalized) {
        byId.delete(id)
        notify()
      }
    }
  }

  function unregister(id) {
    const removed = byId.delete(String(id || '').trim())
    if (removed) notify()
    return removed
  }

  function get(id) {
    return byId.get(String(id || '').trim()) || null
  }

  function list() {
    return Array.from(byId.values()).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  }

  return { register, unregister, get, list, subscribe }
}

function isExcludedPathKey(relKey, excludedSet) {
  if (!relKey) return false
  if (excludedSet.has(relKey)) return true
  const parts = relKey.split('/')
  let prefix = ''
  for (let i = 0; i < parts.length - 1; i += 1) {
    prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]
    if (excludedSet.has(prefix)) return true
  }
  return false
}

/**
 * Mirror Host `resolveEffectiveSelection` + `estimateTokenBudget` in the browser
 * so unchecking a parent folder or file in the preflight tree immediately deducts
 * its subtree from both selected files and the live token meter.
 */
export function computeClientTreeSelection(tree, config = {}, gitSummary = null) {
  const excludedSet = new Set(
    (Array.isArray(config && config.excludedPaths) ? config.excludedPaths : []).map(normalizeRelKey).filter(Boolean),
  )
  const explicitAnchors = Boolean(
    config && (config.explicitAnchors === true || (Array.isArray(config.anchorPaths) && config.anchorPaths.length > 0)),
  )
  const anchorSet = new Set(
    (explicitAnchors && Array.isArray(config.anchorPaths) ? config.anchorPaths : [])
      .map(normalizeRelKey)
      .filter(Boolean),
  )
  const extraSet = new Set(
    (Array.isArray(config && config.extraIncludePaths) ? config.extraIncludePaths : [])
      .map(normalizeRelKey)
      .filter(Boolean),
  )
  const recentLimit =
    config && config.recentSampleCount !== undefined ? Math.max(0, Number(config.recentSampleCount) || 0) : 5
  const budgetLimit =
    config && config.budgetLimit !== undefined
      ? Math.max(1000, Number(config.budgetLimit) || DEFAULT_TOKEN_BUDGET_LIMIT)
      : DEFAULT_TOKEN_BUDGET_LIMIT

  const activeFiles = []
  const excludedRelPaths = []
  let omittedActiveCount = 0

  function walk(node) {
    if (!node || typeof node !== 'object') return
    if (node.type === 'dir') {
      const relKey = normalizeRelKey(node.relPath)
      if (relKey && isExcludedPathKey(relKey, excludedSet)) {
        // Record descendant files as excluded
        for (const child of node.children || []) walkExcluded(child)
        return
      }
      omittedActiveCount += Math.max(0, Number(node.omittedFileCount) || 0)
      for (const child of node.children || []) walk(child)
      return
    }
    const relKey = normalizeRelKey(node.relPath)
    if (isExcludedPathKey(relKey, excludedSet)) {
      excludedRelPaths.push(node.relPath)
      return
    }
    activeFiles.push(node)
  }

  function walkExcluded(node) {
    if (!node || typeof node !== 'object') return
    if (node.type === 'dir') {
      for (const child of node.children || []) walkExcluded(child)
      return
    }
    if (node.relPath) excludedRelPaths.push(node.relPath)
  }

  walk(tree)

  const selected = []
  const selectedKeys = new Set()
  const truncatedNotes = []
  let imageCount = 0

  const tryPick = (file) => {
    const key = normalizeRelKey(file.relPath)
    if (selectedKeys.has(key)) return
    if (file.tier === 4 || !file.readable || file.isNoise) return
    if (file.tier === 3) {
      if (imageCount >= DEFAULT_MAX_IMAGES) {
        truncatedNotes.push(`图片 ${file.relPath} 超出单次最多 ${DEFAULT_MAX_IMAGES} 张上限`)
        return
      }
      imageCount += 1
    }
    selectedKeys.add(key)
    selected.push(file)
  }

  for (const file of activeFiles) {
    const key = normalizeRelKey(file.relPath)
    const isAnchor = explicitAnchors ? anchorSet.has(key) : Boolean(file.isAnchor)
    if (isAnchor || extraSet.has(key)) tryPick(file)
  }

  const recentPool = activeFiles
    .filter((f) => f.readable && !f.isNoise && !selectedKeys.has(normalizeRelKey(f.relPath)))
    .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))
  let recentAdded = 0
  for (const file of recentPool) {
    if (recentAdded >= recentLimit) break
    const prevLen = selected.length
    tryPick(file)
    if (selected.length > prevLen) recentAdded += 1
  }

  const metadataTokens = Math.round(280 + (activeFiles.length + omittedActiveCount) * 12)
  let contentTokens = 0
  for (const file of selected) {
    if (file.tier === 1) {
      const capped = Math.min(Number(file.sizeBytes) || 0, MAX_TEXT_READ_BYTES)
      contentTokens += Math.max(40, Math.round(capped / 3.2))
    } else if (file.tier === 2) {
      contentTokens += 1800
    } else if (file.tier === 3) {
      contentTokens += 1100
    }
  }
  const includeGit = config && typeof config.includeGit === 'boolean' ? config.includeGit : true
  const gitCommits =
    includeGit && gitSummary && Array.isArray(gitSummary.commits) ? Math.min(gitSummary.commits.length, 3) : 0
  const gitChanges =
    includeGit && gitSummary && Array.isArray(gitSummary.workingChanges) ? gitSummary.workingChanges.length : 0
  const gitTokens =
    includeGit && gitSummary && gitSummary.present ? Math.round(gitCommits * 120 + Math.min(gitChanges, 40) * 14) : 0
  const estimatedTokens = metadataTokens + contentTokens + gitTokens

  return {
    activeFiles,
    selectedFiles: selected,
    selectedRelPaths: selected.map((f) => f.relPath),
    excludedRelPaths,
    truncatedNotes,
    hasRichDocs: selected.some((f) => f.tier === 2),
    hasImages: selected.some((f) => f.tier === 3),
    metadataTokens,
    contentTokens,
    gitTokens,
    estimatedTokens,
    overBudget: estimatedTokens > budgetLimit,
    budgetLimit,
  }
}

/**
 * Filter timeline buckets by kind (`all | created | modified | git`) and fold
 * buckets with more than `DEFAULT_BUCKET_VISIBLE` (10) items.
 */
export function partitionTimelineBuckets(timelineBuckets, options = {}) {
  const buckets = timelineBuckets && typeof timelineBuckets === 'object' ? timelineBuckets : {}
  const filter = String(options.filter || 'all')
  const expandedBuckets =
    options.expandedBuckets && typeof options.expandedBuckets === 'object' ? options.expandedBuckets : {}
  const visibleLimit = Math.max(1, Number(options.visibleLimit) || DEFAULT_BUCKET_VISIBLE)

  const out = {}
  for (const key of PRISM_BUCKET_ORDER) {
    const rawList = Array.isArray(buckets[key]) ? buckets[key] : []
    const filtered =
      filter === 'all'
        ? rawList.filter((item) => item && item.eventKind !== 'git')
        : rawList.filter((item) => item && item.eventKind === filter)
    const expanded = Boolean(expandedBuckets[key])
    const visibleItems = expanded || filtered.length <= visibleLimit ? filtered : filtered.slice(0, visibleLimit)
    const remainingCount = Math.max(0, filtered.length - visibleItems.length)
    out[key] = {
      key,
      label: PRISM_BUCKET_LABELS[key] || key,
      totalCount: filtered.length,
      expanded,
      visibleItems,
      remainingCount,
    }
  }
  return out
}

/**
 * Exact normalized path check: navigating to an unconfigured/uncached subfolder
 * exits Prism back to grid/list instead of interrupting normal browsing.
 */
export function shouldStayInPrismOnNavigate(targetPath, configuredPathKeys) {
  const targetKey = normalizePrismClientKey(targetPath)
  if (!targetKey) return false
  const list = Array.isArray(configuredPathKeys) ? configuredPathKeys : []
  for (const rawKey of list) {
    if (normalizePrismClientKey(rawKey) === targetKey) return true
  }
  return false
}

export function triStateFromNullableBool(value) {
  if (value === true) return 'on'
  if (value === false) return 'off'
  return 'inherit'
}

export function nullableBoolFromTriState(mode) {
  if (mode === 'on' || mode === true) return true
  if (mode === 'off' || mode === false) return false
  return null
}

export function resolveEffectivePrismBool(folderVal, globalVal) {
  return typeof folderVal === 'boolean' ? folderVal : Boolean(globalVal === true)
}

export function isDriveRootClientPath(targetPath) {
  const value = String(targetPath || '').trim()
  if (!value) return false
  return (
    /^[A-Za-z]:[\\/]*$/.test(value) || /^[\\/]+$/.test(value) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+[\\/]*$/.test(value)
  )
}

export function isPrismAutoEnterDisabled(targetPath, disabledPathKeys) {
  return shouldStayInPrismOnNavigate(targetPath, disabledPathKeys)
}

export function shouldAutoEnterPrism(targetPath, autoEnterOrOptions, options = {}) {
  const targetKey = normalizePrismClientKey(targetPath)
  if (!targetKey || isDriveRootClientPath(targetPath)) return false
  const isObj = Boolean(
    autoEnterOrOptions && typeof autoEnterOrOptions === 'object' && !Array.isArray(autoEnterOrOptions),
  )
  const enabledKeys = isObj
    ? autoEnterOrOptions.autoEnterPathKeys
    : Array.isArray(autoEnterOrOptions)
      ? autoEnterOrOptions
      : []
  const disabledKeys = isObj
    ? autoEnterOrOptions.autoEnterDisabledPathKeys
    : Array.isArray(options && options.disabledPathKeys)
      ? options.disabledPathKeys
      : []
  const configuredKeys = isObj
    ? autoEnterOrOptions.configuredPathKeys
    : Array.isArray(options && options.configuredPathKeys)
      ? options.configuredPathKeys
      : []
  const globalAutoEnter = isObj
    ? Boolean(autoEnterOrOptions.globalAutoEnter === true)
    : Boolean(options && options.globalAutoEnter === true)
  if (shouldStayInPrismOnNavigate(targetPath, disabledKeys)) return false
  if (shouldStayInPrismOnNavigate(targetPath, enabledKeys)) return true
  if (globalAutoEnter && Array.isArray(configuredKeys) && shouldStayInPrismOnNavigate(targetPath, configuredKeys)) {
    return true
  }
  return false
}

export function formatLedgerToken(value) {
  if (value === null || value === undefined || value === '') return '—'
  const num = Number(value)
  if (!Number.isFinite(num)) return '—'
  return Math.round(num).toLocaleString('en-US')
}

export function sortAndFilterLedgerRows(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  const filter = String(options.pathFilter || options.query || '')
    .trim()
    .toLowerCase()
  const lensFilter = String(options.lensFilter || 'all')
    .trim()
    .toLowerCase()
  const sortKey = String(options.sortKey || options.sortBy || 'createdAt')
  const sortDir = options.sortDir === 'asc' ? 'asc' : 'desc'

  const filtered = list.filter((r) => {
    if (!r) return false
    if (lensFilter && lensFilter !== 'all') {
      const rowLens = String(r.lensId || 'briefing')
        .trim()
        .toLowerCase()
      if (rowLens !== lensFilter) return false
    }
    if (!filter) return true
    const lensLabel = formatLensTitle(r.lensId || 'briefing')
    const haystack =
      `${r.rawPath || ''} ${r.pathKey || ''} ${r.model || ''} ${r.channel || ''} ${r.lensId || ''} ${lensLabel}`.toLowerCase()
    return haystack.includes(filter)
  })

  const numericKeys = new Set([
    'createdAt',
    'uncachedInputTokens',
    'cacheReadTokens',
    'outputTokens',
    'totalTokens',
    'durationMs',
    'id',
  ])

  filtered.sort((a, b) => {
    if (numericKeys.has(sortKey)) {
      const av = a && a[sortKey] !== null && a[sortKey] !== undefined ? Number(a[sortKey]) : null
      const bv = b && b[sortKey] !== null && b[sortKey] !== undefined ? Number(b[sortKey]) : null
      if (av === null && bv === null) return 0
      if (av === null) return 1
      if (bv === null) return -1
      return sortDir === 'asc' ? av - bv : bv - av
    }
    const as = String((a && a[sortKey]) || '')
    const bs = String((b && b[sortKey]) || '')
    return sortDir === 'asc' ? as.localeCompare(bs) : bs.localeCompare(as)
  })

  return filtered
}

function escapeCsvCell(value) {
  const text = String(value == null ? '' : value)
  if (/[",\n\r]/.test(text)) return '"' + text.replace(/"/g, '""') + '"'
  return text
}

export function formatLedgerAsCsv(rows) {
  const headers = ['时间', '透镜', '目录', '通道', '模型', '未命中输入', '缓存命中', '输出', '总计', '耗时(ms)', '状态']
  const lines = [headers.map(escapeCsvCell).join(',')]
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue
    const ts = row.createdAt ? new Date(row.createdAt).toISOString() : '—'
    lines.push(
      [
        ts,
        formatLensTitle(row.lensId || 'briefing'),
        row.rawPath || row.pathKey || '',
        row.channel || '',
        row.model || '—',
        formatLedgerToken(row.uncachedInputTokens),
        formatLedgerToken(row.cacheReadTokens),
        formatLedgerToken(row.outputTokens),
        formatLedgerToken(row.totalTokens),
        row.durationMs != null ? String(row.durationMs) : '—',
        row.status || '',
      ]
        .map(escapeCsvCell)
        .join(','),
    )
  }
  return lines.join('\n')
}

export function formatLedgerAsMarkdown(rows) {
  const lines = [
    '| 时间 | 透镜 | 目录 | 通道 | 模型 | 未命中输入 | 缓存命中 | 输出 | 总计 | 状态 |',
    '| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |',
  ]
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue
    const ts = row.createdAt ? new Date(row.createdAt).toISOString() : '—'
    const lens = formatLensTitle(row.lensId || 'briefing')
    const dir = String(row.rawPath || row.pathKey || '').replace(/\|/g, '\\|')
    const model = String(row.model || '—').replace(/\|/g, '\\|')
    lines.push(
      `| ${ts} | ${lens} | ${dir} | ${row.channel || '—'} | ${model} | ${formatLedgerToken(row.uncachedInputTokens)} | ${formatLedgerToken(row.cacheReadTokens)} | ${formatLedgerToken(row.outputTokens)} | ${formatLedgerToken(row.totalTokens)} | ${row.status || '—'} |`,
    )
  }
  return lines.join('\n')
}

export function formatDiagnosticsReport(diagnostics) {
  const d = diagnostics && typeof diagnostics === 'object' ? diagnostics : {}
  const env = d.env && typeof d.env === 'object' ? d.env : null
  const probe = d.probe && typeof d.probe === 'object' ? d.probe : null
  const runs = Array.isArray(d.runs) ? d.runs : []

  const lines = ['# Prism 内置诊断报告', '']
  if (env) {
    const caps = env.capabilities || {}
    const storeInfo = env.store || {}
    const defSpec = env.defaultModelSpec || {}
    lines.push('## 环境与能力概览')
    lines.push(
      `- 组件启用: ${env.active ? 'true' : 'false'} · 监听句柄: ${env.watcherCount ?? 0} · 脏目录: ${env.dirtyCount ?? 0}`,
    )
    lines.push(
      `- 通道能力: llm.stream=${caps.llmStream ? 'ok' : 'no'}, sessionController=${caps.sessionController ? 'ok' : 'no'} (${Array.isArray(caps.sessionControllerMethods) ? caps.sessionControllerMethods.join(',') : 'none'}), persistence=${caps.sessionPersistence ? 'ok' : 'no'}, permissionPresets=${caps.permissionPresets ? 'ok' : 'no'}`,
    )
    lines.push(
      `- 默认摘要模型: ${defSpec.model ? `${defSpec.provider || '(default)'}::${defSpec.model}${defSpec.reasoningEffort ? ` (${defSpec.reasoningEffort})` : ''}` : '未解析'}`,
    )
    lines.push(
      `- SQLite 双库: ${storeInfo.ok ? `ok (configs=${storeInfo.folderConfigsCount ?? 0}, presets=${storeInfo.presetsCount ?? 0}, logs=${storeInfo.usageLogsCount ?? 0}, cache=${storeInfo.cachedBriefingsCount ?? 0}, baseCache=${storeInfo.baseCacheCount ?? 0}, semanticCache=${storeInfo.semanticCacheCount ?? 0})` : `fail (${storeInfo.error || 'unknown'})`}`,
    )
    if (env.modelCatalogError) {
      lines.push(`- 模型目录异常: ${env.modelCatalogError}`)
    }
    lines.push('')
  }

  if (probe && Array.isArray(probe.checks)) {
    lines.push(`## 最近自检 (${probe.checkedAt ? new Date(probe.checkedAt).toISOString() : '—'})`)
    for (const c of probe.checks) {
      lines.push(`- [${c.status}] ${c.label}: ${c.detail || ''}`)
    }
    lines.push('')
  }

  lines.push(`## 最近运行追踪 (${runs.length})`)
  if (runs.length === 0) {
    lines.push('- 暂无运行记录')
  } else {
    for (const r of runs) {
      if (!r) continue
      const ts = r.startedAt ? new Date(r.startedAt).toISOString() : '—'
      lines.push(
        `### ${r.runId || 'run'} · ${r.status || '—'}${r.errorCode ? ` (${r.errorCode})` : ''} · ${r.channel || '—'}${r.cacheHit ? ' · cacheHit' : r.baseCacheHit ? ' · baseCacheHit' : ''} · ${r.durationMs ?? 0}ms`,
      )
      lines.push(`- 时间: ${ts} · 目录: ${r.rawPath || r.pathKey || '—'}`)
      if (r.modelSpec) {
        lines.push(`- 模型: ${r.modelSpec.provider || '—'}::${r.modelSpec.model || '—'}`)
      }
      if (r.error) lines.push(`- 错误: ${r.error}`)
      if (r.status === 'error') {
        const preview =
          (r.sessionTrace && r.sessionTrace.outputPreview) || (r.streamTrace && r.streamTrace.outputPreview) || ''
        if (preview) {
          lines.push(`- 输出片段: ${String(preview).replace(/\s+/g, ' ').slice(0, 280)}`)
        }
      }
      if (r.sessionTrace) {
        const st = r.sessionTrace
        lines.push(
          `- 只读会话: sessionId=${st.sessionId || '—'}, preset=${st.permissionPreset || '—'}, polls=${st.pollCount ?? 0}, sawRunning=${st.sawRunning ? 'true' : 'false'}, records=${st.recordCount ?? 0}, assistantMsgs=${st.assistantMessageCount ?? 0}, eventsError=${st.eventsError || '—'}`,
        )
        if (st.pendingInput) lines.push(`- 触发审批/提问: ${JSON.stringify(st.pendingInput)}`)
        if (st.lastErrorEvent) lines.push(`- 会话错误事件: ${JSON.stringify(st.lastErrorEvent)}`)
        if (Array.isArray(st.toolCalls) && st.toolCalls.length > 0) {
          lines.push(
            `- 工具调用(${st.toolCalls.length}): ${st.toolCalls.map((t) => `${t.name}${t.isError ? '[ERR]' : ''}`).join(', ')}`,
          )
        }
      }
      if (r.streamTrace) {
        const lt = r.streamTrace
        lines.push(
          `- 流通道: chunks=${lt.chunkCount ?? 0}, fallback=${lt.fallbackUsed ? 'true' : 'false'}, outputChars=${lt.outputChars ?? 0}`,
        )
      }
      if (Array.isArray(r.steps) && r.steps.length > 0) {
        lines.push(`- 步骤: ${r.steps.map((s) => `${s.step}[${s.status}]:${s.detail}`).join(' -> ')}`)
      }
      lines.push('')
    }
  }
  return lines.join('\n')
}

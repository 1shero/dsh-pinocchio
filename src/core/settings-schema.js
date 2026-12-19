/**
 * Persisted settings schema shared by the Host half (`lib/settings.js`) and the
 * browser half (`app.js`).
 *
 * This module is intentionally pure: no filesystem, no DOM, no clock. Keeping
 * one copy of the defaults means the AI-unit ceiling and the theme typography
 * cannot drift between "what the Host writes" and "what the UI shows".
 */

/** Configurable AI-unit ceiling range (§5.4). */
export const AI_MAX_CONCURRENT_UNITS = Object.freeze({ min: 1, max: 8, default: 4 })

/** Configurable max output token ceiling for M9.3-sum card AI summaries. */
export const AI_SUMMARY_MAX_TOKENS = Object.freeze({ min: 100, max: 4000, default: 400 })

/** Configurable concurrent live `session/follow` stream ceiling for the M9.4 workspace preview pane. */
export const AI_PREVIEW_MAX_LIVE_STREAMS = Object.freeze({ min: 1, max: 32, default: 10 })

/** Built-in gradient wallpaper preset count (indices 0..5: 3 dark + 3 light). */
export const WALLPAPER_PRESET_COUNT = 6

/** Configurable background dimming overlay percentage (0..60%). */
export const WALLPAPER_DIM = Object.freeze({ min: 0, max: 60, default: 0 })

/** Default prompt for M9.3-sum card AI summaries (shared by Host and UI reset). */
export const DEFAULT_CARD_SUMMARY_PROMPT = [
  '将下面的 AI 回复提炼为 100–200 字的纯文本摘要，分 2–3 个短段：',
  '1. 语言与原消息一致，不要任何开场套话；',
  '2. 第 1 段：一句话直接说明核心结论或交付结果，≤22 字；',
  '3. 第 2 段：简述最关键的改动内容、核心依据、关键文件名或验证结论，剥离长代码块与工具调用细节。有多项时用简短列表符号（·）逐条分行，不超过四项；',
  '4. 第 3 段（可选）：仅当存在未解决问题、风险或需用户处理的待办时用一句话概括。没有时取消第3段。忽略客套式询问、反问；',
  '5. 仅输出纯文本，每段之间用空换行隔开，严禁使用 Markdown 格式符号。',
].join('\n')

export const DEFAULT_SETTINGS = {
  theme: {
    textSize: '13px',
    lineHeight: '20px',
    codeSize: '13px',
    codeLineHeight: '20px',
    // Opaque background of the full-canvas workspace manager. Users may set it
    // through __FM_THEME__.set({ managerBackground: '#rrggbb' }).
    managerBackground: '#151517',
  },
  preview: {
    // false: show the rendered first page, switch manually; true: open the
    // browser's own PDF viewer for every PDF.
    rawPdf: false,
  },
  cache: {
    // Empty means "<plugin>/cache". Only disk tiers use it.
    dir: '',
  },
  ai: {
    // Visible AI units per workspace; lowering it only blocks new units.
    maxConcurrentUnits: AI_MAX_CONCURRENT_UNITS.default,
    // M9.3-sum card AI summary settings.
    summaryEnabled: true,
    summaryModel: '',
    summaryEffort: '',
    summaryMaxTokens: AI_SUMMARY_MAX_TOKENS.default,
    summaryPrompt: '',
    // Wave 1.5 v2 high-precision Agent phase chapter model (empty => Host catalog.default, high effort).
    phaseModel: '',
    // M9.4 workspace preview live stream concurrency ceiling.
    previewMaxLiveStreams: AI_PREVIEW_MAX_LIVE_STREAMS.default,
    // Hide plugin's unified internal workspace tree (toaster / supervisor / temp) by default.
    showInternalWorkspaces: false,
    // AI panel bidirectional impedance (Wave 1-2 / 1.5).
    panelCompactDefault: true,
    panelAutoPrecompress: true,
    panelPhaseChaptersEnabled: true,
    panelTimelineBookmarkDrawer: true,
    panelAiSearchEnabled: true,
    panelFoldLongUserMessages: true,
    panelCompressLongUserMessages: false,
    panelDoubleClickCompact: true,
  },
  wallpaper: {
    // 'preset' uses built-in gradient index 0..2; 'custom' uses a Host-stored image id.
    kind: 'preset',
    preset: 0,
    customId: '',
    // Darkening overlay percentage (0..60) over the desktop background for legibility.
    dim: WALLPAPER_DIM.default,
  },
  schedule: {
    // Host-level permanent exclusion rules applied before schedule scanning & indexing.
    hiddenWorkspaceIds: Object.freeze([]),
    hiddenPathPrefixes: Object.freeze([]),
    hiddenTitleKeywords: Object.freeze([]),
    hideInternalByDefault: true,
  },
}

/** Known sections/fields. Unknown keys are dropped instead of persisted. */
const SECTION_FIELDS = Object.freeze({
  theme: Object.freeze(['textSize', 'lineHeight', 'codeSize', 'codeLineHeight', 'managerBackground']),
  preview: Object.freeze(['rawPdf']),
  cache: Object.freeze(['dir']),
  ai: Object.freeze([
    'maxConcurrentUnits',
    'summaryEnabled',
    'summaryModel',
    'summaryEffort',
    'summaryMaxTokens',
    'summaryPrompt',
    'phaseModel',
    'previewMaxLiveStreams',
    'showInternalWorkspaces',
    'panelCompactDefault',
    'panelAutoPrecompress',
    'panelPhaseChaptersEnabled',
    'panelTimelineBookmarkDrawer',
    'panelAiSearchEnabled',
    'panelFoldLongUserMessages',
    'panelCompressLongUserMessages',
    'panelDoubleClickCompact',
  ]),
  wallpaper: Object.freeze(['kind', 'preset', 'customId', 'dim']),
  schedule: Object.freeze(['hiddenWorkspaceIds', 'hiddenPathPrefixes', 'hiddenTitleKeywords', 'hideInternalByDefault']),
})

export const SETTINGS_SECTIONS = Object.freeze(Object.keys(SECTION_FIELDS))

const FONT_SIZE = /^\d+(\.\d+)?(px|rem|em)$/
const LINE_HEIGHT = /^\d+(\.\d+)?(px|rem|em)$/
// #rgb / #rgba / #rrggbb / #rrggbbaa, uppercase allowed.
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i

function size(value, fallback) {
  const text = String(value === undefined || value === null ? '' : value).trim()
  return FONT_SIZE.test(text) ? text : fallback
}

/**
 * Opaque UI color for the workspace-manager canvas. Only hex colors are
 * accepted, so a value can never turn the manager into a named/transparent
 * color; invalid input falls back to the default.
 */
export function sanitizeManagerBackground(value) {
  const text = String(value === undefined || value === null ? '' : value).trim()
  return HEX_COLOR.test(text) ? text.toLowerCase() : ''
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

/**
 * Coerce one AI-unit ceiling into the supported 1..8 integer range.
 *
 * Only a real finite number is accepted; a string or a missing value is not a
 * user decision and falls back to the default instead of being coerced.
 */
export function clampAiMaxConcurrentUnits(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return AI_MAX_CONCURRENT_UNITS.default
  const rounded = Math.round(value)
  return Math.max(AI_MAX_CONCURRENT_UNITS.min, Math.min(AI_MAX_CONCURRENT_UNITS.max, rounded))
}

/**
 * Coerce card-summary maxTokens into the supported 100..4000 integer range.
 * Only a real finite number is accepted; strings or missing values fall back
 * to the default (400).
 */
export function clampAiSummaryMaxTokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return AI_SUMMARY_MAX_TOKENS.default
  const rounded = Math.round(value)
  return Math.max(AI_SUMMARY_MAX_TOKENS.min, Math.min(AI_SUMMARY_MAX_TOKENS.max, rounded))
}

/**
 * Coerce preview live-stream concurrency ceiling into the supported 1..32 integer range.
 * Only a real finite number is accepted; strings or missing values fall back to default (10).
 */
export function clampPreviewMaxLiveStreams(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return AI_PREVIEW_MAX_LIVE_STREAMS.default
  const rounded = Math.round(value)
  return Math.max(AI_PREVIEW_MAX_LIVE_STREAMS.min, Math.min(AI_PREVIEW_MAX_LIVE_STREAMS.max, rounded))
}

/** Safe single-segment custom wallpaper id (no path separators or traversal). */
const WALLPAPER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/i

export function sanitizeWallpaperId(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return WALLPAPER_ID_RE.test(trimmed) ? trimmed : ''
}

/** Clamp a built-in wallpaper preset index into 0..(WALLPAPER_PRESET_COUNT - 1). */
export function clampWallpaperPreset(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  const rounded = Math.round(value)
  return Math.max(0, Math.min(WALLPAPER_PRESET_COUNT - 1, rounded))
}

/** Clamp the wallpaper dimming overlay percentage into 0..60. */
export function clampWallpaperDim(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return WALLPAPER_DIM.default
  const rounded = Math.round(value)
  return Math.max(WALLPAPER_DIM.min, Math.min(WALLPAPER_DIM.max, rounded))
}

/** Normalize the persisted wallpaper selection object. */
export function sanitizeWallpaperSetting(input) {
  const source = isRecord(input) ? input : {}
  const preset = clampWallpaperPreset(source.preset)
  const customId = sanitizeWallpaperId(source.customId)
  const kind = source.kind === 'custom' && customId ? 'custom' : 'preset'
  const dim = clampWallpaperDim(source.dim)
  return { kind, preset, customId, dim }
}

const MAX_SCHEDULE_HIDDEN_IDS = 500
const MAX_SCHEDULE_HIDDEN_PREFIXES = 200
const MAX_SCHEDULE_HIDDEN_KEYWORDS = 200
const MAX_SCHEDULE_KEYWORD_LEN = 120

function normalizePathPrefixKey(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
  if (!clean) return ''
  return /^[a-z]:/i.test(clean) ? clean.toLowerCase() : clean
}

function isPathUnderPrefixPure(targetPath, prefixPath) {
  const target = normalizePathPrefixKey(targetPath)
  const prefix = normalizePathPrefixKey(prefixPath)
  if (!target || !prefix) return false
  return target === prefix || target.startsWith(`${prefix}/`)
}

/** Normalize the persisted Host-level schedule exclusion settings. */
export function sanitizeScheduleSettings(input) {
  const source = isRecord(input) ? input : {}

  const hiddenWorkspaceIds = []
  const seenIds = new Set()
  if (Array.isArray(source.hiddenWorkspaceIds)) {
    for (const item of source.hiddenWorkspaceIds) {
      if (hiddenWorkspaceIds.length >= MAX_SCHEDULE_HIDDEN_IDS) break
      const clean = String(item || '').trim()
      if (!clean || seenIds.has(clean)) continue
      seenIds.add(clean)
      hiddenWorkspaceIds.push(clean)
    }
  }

  const hiddenPathPrefixes = []
  const seenPrefixes = new Set()
  if (Array.isArray(source.hiddenPathPrefixes)) {
    for (const item of source.hiddenPathPrefixes) {
      if (hiddenPathPrefixes.length >= MAX_SCHEDULE_HIDDEN_PREFIXES) break
      const clean = String(item || '').trim()
      const norm = normalizePathPrefixKey(clean)
      if (!clean || !norm || seenPrefixes.has(norm)) continue
      seenPrefixes.add(norm)
      hiddenPathPrefixes.push(clean)
    }
  }

  const hiddenTitleKeywords = []
  const seenKeywords = new Set()
  if (Array.isArray(source.hiddenTitleKeywords)) {
    for (const item of source.hiddenTitleKeywords) {
      if (hiddenTitleKeywords.length >= MAX_SCHEDULE_HIDDEN_KEYWORDS) break
      const clean = String(item || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_SCHEDULE_KEYWORD_LEN)
      const norm = clean.toLowerCase()
      if (!clean || seenKeywords.has(norm)) continue
      seenKeywords.add(norm)
      hiddenTitleKeywords.push(clean)
    }
  }

  return {
    hiddenWorkspaceIds,
    hiddenPathPrefixes,
    hiddenTitleKeywords,
    hideInternalByDefault: source.hideInternalByDefault !== false,
  }
}

/** Evaluate whether a workspace (or standalone path) is permanently excluded by Host schedule settings. */
export function isWorkspacePermanentlyExcluded(ws, scheduleSettings) {
  if (!ws || !scheduleSettings) return { excluded: false, byId: false, byPrefix: false }
  const hiddenIds = Array.isArray(scheduleSettings.hiddenWorkspaceIds) ? scheduleSettings.hiddenWorkspaceIds : []
  const hiddenPrefixes = Array.isArray(scheduleSettings.hiddenPathPrefixes) ? scheduleSettings.hiddenPathPrefixes : []
  const id = String(ws.id || '').trim()
  const altId = String(ws.altId || ws.workspaceId || '').trim()
  const byId = Boolean((id && hiddenIds.includes(id)) || (altId && hiddenIds.includes(altId)))
  let byPrefix = false
  if (ws.path && hiddenPrefixes.length > 0) {
    for (const prefix of hiddenPrefixes) {
      if (isPathUnderPrefixPure(ws.path, prefix)) {
        byPrefix = true
        break
      }
    }
  }
  return { excluded: byId || byPrefix, byId, byPrefix }
}

/** Case-insensitive substring match against configured `hiddenTitleKeywords`. */
export function matchesHiddenTitleKeyword(candidates, scheduleSettings) {
  const keywords =
    scheduleSettings && Array.isArray(scheduleSettings.hiddenTitleKeywords)
      ? scheduleSettings.hiddenTitleKeywords
      : null
  if (!keywords || keywords.length === 0) return false
  const lowers = []
  for (const raw of Array.isArray(candidates) ? candidates : []) {
    const s = String(raw || '')
      .trim()
      .toLowerCase()
    if (s) lowers.push(s)
  }
  if (lowers.length === 0) return false
  for (const kw of keywords) {
    const needle = String(kw || '').toLowerCase()
    if (!needle) continue
    for (const hay of lowers) {
      if (hay.includes(needle)) return true
    }
  }
  return false
}

/** Coerce arbitrary JSON into the supported settings shape. */
export function sanitizeSettings(input) {
  const source = isRecord(input) ? input : {}
  const theme = isRecord(source.theme) ? source.theme : {}
  const preview = isRecord(source.preview) ? source.preview : {}
  const cache = isRecord(source.cache) ? source.cache : {}
  const ai = isRecord(source.ai) ? source.ai : {}
  const wallpaper = isRecord(source.wallpaper) ? source.wallpaper : {}
  const schedule = isRecord(source.schedule) ? source.schedule : {}
  return {
    theme: {
      textSize: size(theme.textSize, DEFAULT_SETTINGS.theme.textSize),
      lineHeight: size(theme.lineHeight, DEFAULT_SETTINGS.theme.lineHeight),
      codeSize: size(theme.codeSize, DEFAULT_SETTINGS.theme.codeSize),
      codeLineHeight: size(theme.codeLineHeight, DEFAULT_SETTINGS.theme.codeLineHeight),
      managerBackground: sanitizeManagerBackground(theme.managerBackground) || DEFAULT_SETTINGS.theme.managerBackground,
    },
    preview: {
      rawPdf: preview.rawPdf === true,
    },
    cache: {
      dir: typeof cache.dir === 'string' ? cache.dir.slice(0, 500) : '',
    },
    ai: {
      maxConcurrentUnits: clampAiMaxConcurrentUnits(ai.maxConcurrentUnits),
      summaryEnabled: ai.summaryEnabled !== false,
      summaryModel: typeof ai.summaryModel === 'string' ? ai.summaryModel.trim().slice(0, 200) : '',
      summaryEffort: typeof ai.summaryEffort === 'string' ? ai.summaryEffort.trim().slice(0, 64) : '',
      summaryMaxTokens: clampAiSummaryMaxTokens(ai.summaryMaxTokens),
      summaryPrompt: typeof ai.summaryPrompt === 'string' ? ai.summaryPrompt.slice(0, 8000) : '',
      phaseModel: typeof ai.phaseModel === 'string' ? ai.phaseModel.trim().slice(0, 200) : '',
      previewMaxLiveStreams: clampPreviewMaxLiveStreams(ai.previewMaxLiveStreams),
      showInternalWorkspaces: ai.showInternalWorkspaces === true,
      panelCompactDefault: ai.panelCompactDefault !== false,
      panelAutoPrecompress: ai.panelAutoPrecompress !== false,
      panelPhaseChaptersEnabled: ai.panelPhaseChaptersEnabled !== false,
      panelTimelineBookmarkDrawer: ai.panelTimelineBookmarkDrawer !== false,
      panelAiSearchEnabled: ai.panelAiSearchEnabled !== false,
      panelFoldLongUserMessages: ai.panelFoldLongUserMessages !== false,
      panelCompressLongUserMessages: ai.panelCompressLongUserMessages === true,
      panelDoubleClickCompact: ai.panelDoubleClickCompact !== false,
    },
    wallpaper: sanitizeWallpaperSetting(wallpaper),
    schedule: sanitizeScheduleSettings(schedule),
  }
}

/**
 * Merge one partial settings patch over the current settings, section by
 * section and field by field.
 *
 * - a section absent from the patch keeps every current field;
 * - a field absent from a present section keeps its current value;
 * - a non-object section is ignored (the current section survives);
 * - only known fields are copied, so unknown keys never reach the file.
 *
 * Values are not validated here: the caller runs `sanitizeSettings()` on the
 * merged result, so an illegal value is cleaned exactly like a full save.
 */
export function mergeSettingsPatch(current, patch) {
  const base = isRecord(current) ? current : {}
  const input = isRecord(patch) ? patch : {}
  const merged = {}
  for (const section of SETTINGS_SECTIONS) {
    const baseSection = isRecord(base[section]) ? base[section] : {}
    const patchSection = hasOwn(input, section) && isRecord(input[section]) ? input[section] : null
    const next = {}
    for (const field of SECTION_FIELDS[section]) {
      if (patchSection && hasOwn(patchSection, field)) next[field] = patchSection[field]
      else if (hasOwn(baseSection, field)) next[field] = baseSection[field]
    }
    merged[section] = next
  }
  return merged
}

/**
 * Pure client-side Workspace Schedule model (`src/supervisor/workspace-schedule-model.js`).
 *
 * Layer 2 (`supervisor`), zero external/Node dependencies, zero module-level mutable state.
 * Owns date & fixed 3-day bucket math, pre-checkbox active workspace computation,
 * filtering, net-duration union, 42px visual-bottom column packing, Chinese-locale sorting,
 * 8-swatch mineral palette, and directional popover placement.
 */

export const SCHEDULE_PX_PER_HOUR = 66
export const SCHEDULE_MIN_BLOCK_PX = 42
export const SCHEDULE_MIN_VISUAL_MINUTES = 40
export const SCHEDULE_POPOVER_WIDTH = 392
export const SCHEDULE_POPOVER_EST_HEIGHT = 480

export const SCHEDULE_WS_SWATCHES = Object.freeze([
  Object.freeze({ key: 'teal', label: '松石青', cssVar: '--fm-sched-ws-teal' }),
  Object.freeze({ key: 'ochre', label: '暖赭黄', cssVar: '--fm-sched-ws-ochre' }),
  Object.freeze({ key: 'indigo', label: '靛蓝灰', cssVar: '--fm-sched-ws-indigo' }),
  Object.freeze({ key: 'terracotta', label: '陶土红', cssVar: '--fm-sched-ws-terracotta' }),
  Object.freeze({ key: 'moss', label: '苔藓绿', cssVar: '--fm-sched-ws-moss' }),
  Object.freeze({ key: 'plum', label: '梅子紫', cssVar: '--fm-sched-ws-plum' }),
  Object.freeze({ key: 'umber', label: '焦茶棕', cssVar: '--fm-sched-ws-umber' }),
  Object.freeze({ key: 'steel', label: '钢蓝灰', cssVar: '--fm-sched-ws-steel' }),
  Object.freeze({ key: 'coral', label: '珊瑚红', cssVar: '--fm-sched-ws-coral' }),
  Object.freeze({ key: 'jade', label: '翡翠绿', cssVar: '--fm-sched-ws-jade' }),
  Object.freeze({ key: 'cyan', label: '天青蓝', cssVar: '--fm-sched-ws-cyan' }),
  Object.freeze({ key: 'violet', label: '紫罗兰', cssVar: '--fm-sched-ws-violet' }),
  Object.freeze({ key: 'amber', label: '琥珀金', cssVar: '--fm-sched-ws-amber' }),
  Object.freeze({ key: 'rose', label: '玫瑰粉', cssVar: '--fm-sched-ws-rose' }),
  Object.freeze({ key: 'olive', label: '橄榄绿', cssVar: '--fm-sched-ws-olive' }),
  Object.freeze({ key: 'slate', label: '岩板灰', cssVar: '--fm-sched-ws-slate' }),
])

export const SWATCH_HEX_BY_THEME = Object.freeze({
  dark: Object.freeze({
    teal: '#5da89a',
    ochre: '#d49c54',
    indigo: '#7c92e6',
    terracotta: '#d47b66',
    moss: '#84b36d',
    plum: '#b482cc',
    umber: '#b38e72',
    steel: '#7ba3c4',
    coral: '#db7485',
    jade: '#54b080',
    cyan: '#54aac2',
    violet: '#9982e0',
    amber: '#cbb34c',
    rose: '#cf7ba8',
    olive: '#9fb255',
    slate: '#909ba8',
  }),
  light: Object.freeze({
    teal: '#2d7d70',
    ochre: '#a86c1c',
    indigo: '#465cc2',
    terracotta: '#b54d38',
    moss: '#4d8038',
    plum: '#824d9e',
    umber: '#855e42',
    steel: '#3f6f96',
    coral: '#b84458',
    jade: '#247d50',
    cyan: '#1e7a94',
    violet: '#664cb8',
    amber: '#8f7614',
    rose: '#9c4876',
    olive: '#687a20',
    slate: '#5a6573',
  }),
})

export const SCHEDULE_PHASE_TYPES = Object.freeze([
  Object.freeze({ key: 'design', label: '设计', colorVar: '--fm-sched-ph-design' }),
  Object.freeze({ key: 'implement', label: '实现', colorVar: '--fm-sched-ph-implement' }),
  Object.freeze({ key: 'debug', label: '排查', colorVar: '--fm-sched-ph-debug' }),
  Object.freeze({ key: 'polish', label: '打磨', colorVar: '--fm-sched-ph-polish' }),
  Object.freeze({ key: 'research', label: '调研', colorVar: '--fm-sched-ph-research' }),
  Object.freeze({ key: 'discuss', label: '讨论', colorVar: '--fm-sched-ph-discuss' }),
  Object.freeze({ key: 'none', label: '未划章', colorVar: '--fm-sched-ph-none' }),
])

const WEEKDAY_ZH = Object.freeze(['周日', '周一', '周二', '周三', '周四', '周五', '周六'])
const DAY_MS = 86400000

function pad2(n) {
  return String(Math.floor(n)).padStart(2, '0')
}

export function defaultWsSwatchKey(pathOrId) {
  const str = String(pathOrId || '')
    .trim()
    .toLowerCase()
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return SCHEDULE_WS_SWATCHES[(h >>> 0) % SCHEDULE_WS_SWATCHES.length].key
}

export function isPresetSwatchKey(raw) {
  return typeof raw === 'string' && SCHEDULE_WS_SWATCHES.some((s) => s.key === raw)
}

export function normalizeCustomHexColor(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().toLowerCase()
  const hex = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
  if (/^[0-9a-f]{6}$/.test(hex)) return `#${hex}`
  if (/^[0-9a-f]{3}$/.test(hex)) {
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`
  }
  return null
}

export function normalizeWsColorValue(raw) {
  if (typeof raw !== 'string') return null
  const low = raw.trim().toLowerCase()
  if (isPresetSwatchKey(low)) return low
  return normalizeCustomHexColor(low)
}

function parseHexRgb(hex) {
  const n = Number.parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function rgbToHex(r, g, b) {
  const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)))
  const toHex = (v) => clampByte(v).toString(16).padStart(2, '0')
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`
}

function relativeLuminance(r, g, b) {
  const lin = (c) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function rgbToHsl(r, g, b) {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0)
  else if (max === gn) h = (bn - rn) / d + 2
  else h = (rn - gn) / d + 4
  return [h / 6, s, l]
}

function hslToRgb(h, s, l) {
  if (s === 0) {
    const v = l * 255
    return [v, v, v]
  }
  const hue2rgb = (p, q, tRaw) => {
    let t = tRaw
    if (t < 0) t += 1
    if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return [hue2rgb(p, q, h + 1 / 3) * 255, hue2rgb(p, q, h) * 255, hue2rgb(p, q, h - 1 / 3) * 255]
}

/**
 * Lightly clamps extreme dark/bright custom hex colors solely for text labels
 * using a 10-step binary search on HSL lightness against WCAG relative luminance
 * (dark theme >= 0.22, light theme <= 0.26).
 */
export function clampCustomTextColorForTheme(hex, themeMode = 'dark') {
  const [r, g, b] = parseHexRgb(hex)
  const lum = relativeLuminance(r, g, b)
  if (themeMode === 'dark' && lum < 0.14) {
    const [h, s, l] = rgbToHsl(r, g, b)
    let lo = l
    let hi = 0.92
    let best = hslToRgb(h, s, hi)
    for (let i = 0; i < 10; i += 1) {
      const mid = (lo + hi) / 2
      const rgb = hslToRgb(h, s, mid)
      if (relativeLuminance(rgb[0], rgb[1], rgb[2]) >= 0.22) {
        best = rgb
        hi = mid
      } else {
        lo = mid
      }
    }
    return rgbToHex(best[0], best[1], best[2])
  }
  if (themeMode === 'light' && lum > 0.62) {
    const [h, s, l] = rgbToHsl(r, g, b)
    let lo = 0.12
    let hi = l
    let best = hslToRgb(h, s, lo)
    for (let i = 0; i < 10; i += 1) {
      const mid = (lo + hi) / 2
      const rgb = hslToRgb(h, s, mid)
      if (relativeLuminance(rgb[0], rgb[1], rgb[2]) <= 0.26) {
        best = rgb
        lo = mid
      } else {
        hi = mid
      }
    }
    return rgbToHex(best[0], best[1], best[2])
  }
  return hex
}

export function resolveWsDefaultSwatch(workspace) {
  if (workspace && workspace.defaultSwatch && isPresetSwatchKey(workspace.defaultSwatch)) {
    return workspace.defaultSwatch
  }
  return defaultWsSwatchKey((workspace && (workspace.path || workspace.id || workspace.name)) || '')
}

export function resolveWsColorValue(workspace, wsColorMap) {
  if (!workspace || typeof workspace !== 'object') return SCHEDULE_WS_SWATCHES[0].key
  const map = wsColorMap && typeof wsColorMap === 'object' ? wsColorMap : null
  const byId = map && workspace.id && Object.hasOwn(map, workspace.id) ? normalizeWsColorValue(map[workspace.id]) : null
  const byPath =
    !byId && map && workspace.path && Object.hasOwn(map, workspace.path)
      ? normalizeWsColorValue(map[workspace.path])
      : null
  return byId || byPath || resolveWsDefaultSwatch(workspace)
}

export function resolveWsColorCss(workspace, wsColorMap, themeMode = 'dark') {
  const mode = themeMode === 'light' ? 'light' : 'dark'
  const map = wsColorMap && typeof wsColorMap === 'object' ? wsColorMap : null
  const byId =
    workspace && workspace.id && map && Object.hasOwn(map, workspace.id)
      ? normalizeWsColorValue(map[workspace.id])
      : null
  const byPath =
    !byId && workspace && workspace.path && map && Object.hasOwn(map, workspace.path)
      ? normalizeWsColorValue(map[workspace.path])
      : null
  const rawOverride = byId || byPath
  const value = rawOverride || resolveWsDefaultSwatch(workspace)
  const isOverridden = rawOverride !== null

  if (isPresetSwatchKey(value)) {
    const barCss = `var(--fm-sched-ws-${value})`
    return {
      value,
      isCustom: false,
      isOverridden,
      barCss,
      bgCss: `var(--fm-sched-ws-${value}-bg)`,
      textCss: barCss,
      hexPreview: SWATCH_HEX_BY_THEME[mode][value],
    }
  }

  const [r, g, b] = parseHexRgb(value)
  const alpha = mode === 'light' ? 0.12 : 0.21
  return {
    value,
    isCustom: true,
    isOverridden,
    barCss: value,
    bgCss: `rgba(${r}, ${g}, ${b}, ${alpha})`,
    textCss: clampCustomTextColorForTheme(value, mode),
    hexPreview: value,
  }
}

export function resolveWsSwatchKey(workspace, wsColorMap) {
  const val = resolveWsColorValue(workspace, wsColorMap)
  return isPresetSwatchKey(val) ? val : resolveWsDefaultSwatch(workspace)
}

export function toLocalIsoDate(dateOrMs = Date.now()) {
  const d = dateOrMs instanceof Date ? dateOrMs : new Date(Number(dateOrMs) || Date.now())
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function parseIsoDateUtcMs(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim())
  if (!m) return NaN
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

export function shiftIsoDate(iso, deltaDays) {
  const base = parseIsoDateUtcMs(iso)
  if (!Number.isFinite(base)) return String(iso || '')
  const d = new Date(base + Math.round(Number(deltaDays) || 0) * DAY_MS)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

export function diffDaysIso(targetIso, baseIso) {
  const a = parseIsoDateUtcMs(targetIso)
  const b = parseIsoDateUtcMs(baseIso)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0
  return Math.round((a - b) / DAY_MS)
}

/**
 * Fixed 3-day bucket end date anchored to `todayIso`:
 * `[today-2, today-1, today]`, `[today-5, today-4, today-3]`, `[today+1, today+2, today+3]`, ...
 */
export function get3DayBucketEnd(iso, todayIso) {
  const delta = diffDaysIso(iso, todayIso)
  const k = Math.ceil(delta / 3) || 0
  return shiftIsoDate(todayIso, k * 3)
}

export function getMondayOfIso(iso) {
  const ms = parseIsoDateUtcMs(iso)
  const dow = Number.isFinite(ms) ? (new Date(ms).getUTCDay() + 6) % 7 : 0
  return shiftIsoDate(iso, -dow)
}

export function getWeekdayOfIso(iso) {
  const ms = parseIsoDateUtcMs(iso)
  return Number.isFinite(ms) ? new Date(ms).getUTCDay() : 1
}

/**
 * Visible ISO date list for `'day'`, `'3day'` (fixed 3-day buckets), or `'week'` (Mon–Sun).
 * In `'week'` span, optional `weekOptions.hiddenWeekdays` (JS `0=Sun..6=Sat`) are omitted unless
 * present in `weekOptions.tempRevealedDates` (always keeping >= 1 visible day).
 */
export function getVisibleDates(anchorIso, span, todayIso, weekOptions) {
  const anchor = String(anchorIso || todayIso || toLocalIsoDate())
  const refToday = String(todayIso || toLocalIsoDate())
  if (span === 'day') return [anchor]
  if (span === 'week') {
    const mon = getMondayOfIso(anchor)
    const fullWeek = []
    for (let i = 0; i < 7; i += 1) fullWeek.push(shiftIsoDate(mon, i))
    const hiddenRaw = weekOptions && weekOptions.hiddenWeekdays
    const hiddenSet = hiddenRaw instanceof Set ? hiddenRaw : Array.isArray(hiddenRaw) ? new Set(hiddenRaw) : null
    if (!hiddenSet || hiddenSet.size === 0) return fullWeek
    const tempRaw = weekOptions && weekOptions.tempRevealedDates
    const tempSet = tempRaw instanceof Set ? tempRaw : Array.isArray(tempRaw) ? new Set(tempRaw) : null
    const filtered = fullWeek.filter((iso) => {
      if (tempSet && tempSet.has(iso)) return true
      return !hiddenSet.has(getWeekdayOfIso(iso))
    })
    return filtered.length > 0 ? filtered : fullWeek
  }
  const end = get3DayBucketEnd(anchor, refToday)
  return [shiftIsoDate(end, -2), shiftIsoDate(end, -1), end]
}

export function findNearestVisibleDate(targetIso, visibleDates) {
  if (!Array.isArray(visibleDates) || visibleDates.length === 0) return targetIso
  if (visibleDates.includes(targetIso)) return targetIso
  let best = visibleDates[0]
  let bestDist = Math.abs(diffDaysIso(best, targetIso))
  for (let i = 1; i < visibleDates.length; i += 1) {
    const iso = visibleDates[i]
    const dist = Math.abs(diffDaysIso(iso, targetIso))
    if (dist < bestDist) {
      bestDist = dist
      best = iso
    }
  }
  return best
}

export function resolveNextTempRevealedDates({
  current = [],
  anchorDate,
  targetIso,
  span,
  hiddenWeekdays,
  allowReveal,
}) {
  const sameWeek = getMondayOfIso(anchorDate) === getMondayOfIso(targetIso)
  const hiddenSet = hiddenWeekdays instanceof Set ? hiddenWeekdays : new Set(hiddenWeekdays || [])
  const shouldReveal = allowReveal && span === 'week' && hiddenSet.has(getWeekdayOfIso(targetIso))
  if (shouldReveal) {
    if (!sameWeek) return [targetIso]
    return current.includes(targetIso) ? current.slice() : current.concat([targetIso])
  }
  return sameWeek ? current.slice() : []
}

export function computeMergedStretches(dayBlocks, startMinBound, endMinBound) {
  const ivs = []
  for (const b of Array.isArray(dayBlocks) ? dayBlocks : []) {
    if (!b) continue
    if (b.endMin <= startMinBound || b.startMin >= endMinBound) continue
    const s = Math.max(startMinBound, b.startMin)
    const e = Math.min(endMinBound, b.endMin)
    if (e > s) ivs.push([s, e])
  }
  if (ivs.length === 0) return []
  ivs.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out = [{ startMin: ivs[0][0], endMin: ivs[0][1] }]
  for (let i = 1; i < ivs.length; i += 1) {
    const last = out[out.length - 1]
    if (ivs[i][0] <= last.endMin) {
      last.endMin = Math.max(last.endMin, ivs[i][1])
    } else {
      out.push({ startMin: ivs[i][0], endMin: ivs[i][1] })
    }
  }
  return out
}

export function computeVisibleStretchLabels(dayBlocks, startMinBound, endMinBound, minGapPct = 5.5) {
  const totalMin = Math.max(1, endMinBound - startMinBound)
  const stretches = computeMergedStretches(dayBlocks, startMinBound, endMinBound)
  const out = []
  for (let i = 0; i < stretches.length; i += 1) {
    const st = stretches[i]
    const endPct = ((st.endMin - startMinBound) / totalMin) * 100
    const nextStartPct = i + 1 < stretches.length ? ((stretches[i + 1].startMin - startMinBound) / totalMin) * 100 : 100
    if (nextStartPct - endPct < minGapPct) continue
    out.push({
      startMin: st.startMin,
      endMin: st.endMin,
      durationMin: st.endMin - st.startMin,
      endPct,
    })
  }
  return out
}

export function scrubHighlightKey(blockId, msgIdx) {
  return `${blockId}#${msgIdx}`
}

export function makeFallbackMessage(b) {
  return {
    index: 1,
    turn: (b && b.firstTurn) || 1,
    endTurn: (b && b.firstTurn) || 1,
    turnSpan: Math.max(1, (b && b.turnCount) || 1),
    seq: (b && (b.firstSeq || b.startSeq)) || 0,
    startSeq: (b && b.startSeq) || 0,
    endSeq: (b && b.endSeq) || 0,
    startTs: (b && b.startTs) || 0,
    endTs: (b && b.endTs) || 0,
    startMin: (b && (b._origStartMin ?? b.startMin)) || 0,
    endMin: (b && (b._origEndMin ?? b.endMin)) || 1,
    triggerKind: 'human',
    isScheduled: false,
    isFallback: true,
    userPreview: (b && (b.title || b.sessionTitle)) || '',
    replyPreview: (b && b.snippet) || '',
    foldedCount: (b && b.foldedWakeupCount) || 0,
    foldedKinds: [],
    files: (b && b.files) || [],
    fileCount: (b && b.fileCount) || 0,
    isInFlight: Boolean(b && b.isLive),
  }
}

export function resolveActiveMessagesAt(blocks, hoverMin, tolMin, windowBounds = null) {
  const safeTol = Math.max(0, Number(tolMin) || 0)
  const hits = []
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b) continue
    if (windowBounds && (b.endMin <= windowBounds.startMin || b.startMin >= windowBounds.endMin)) continue
    const visStart = windowBounds ? Math.max(windowBounds.startMin, b.startMin) : b.startMin
    const visEnd = windowBounds ? Math.min(windowBounds.endMin, b.endMin) : b.endMin
    if (visStart - safeTol > hoverMin || visEnd + safeTol < hoverMin) continue
    const msgs = Array.isArray(b.messages) && b.messages.length > 0 ? b.messages : [makeFallbackMessage(b)]
    const exact = []
    for (let i = 0; i < msgs.length; i += 1) {
      const m = msgs[i]
      const ms = m.startMin
      const me = Math.max(m.endMin || m.startMin + 5, m.startMin + 2)
      if (ms - safeTol <= hoverMin && me + safeTol >= hoverMin) {
        exact.push({ block: b, msg: m, msgIdx: m.index || i + 1, viaGap: false })
      }
    }
    if (exact.length > 0) {
      hits.push(...exact)
    } else {
      let chosenIdx = 0
      for (let i = 0; i < msgs.length; i += 1) {
        if (msgs[i].startMin <= hoverMin) chosenIdx = i
        else break
      }
      const chosen = msgs[chosenIdx]
      hits.push({ block: b, msg: chosen, msgIdx: chosen.index || chosenIdx + 1, viaGap: true })
    }
  }
  hits.sort((a, b) => a.msg.startMin - b.msg.startMin || a.block.startMin - b.block.startMin || a.msgIdx - b.msgIdx)
  return hits
}

/**
 * 6-week (42-day) Monday-first mini-month calendar grid for `(year, month0)`.
 */
export function getMonthGridDates(year, month0) {
  const y = Math.floor(Number(year))
  const m = Math.floor(Number(month0))
  const firstUtc = Date.UTC(y, m, 1)
  const firstDow = (new Date(firstUtc).getUTCDay() + 6) % 7
  const startUtc = firstUtc - firstDow * DAY_MS
  const cells = []
  for (let i = 0; i < 42; i += 1) {
    const d = new Date(startUtc + i * DAY_MS)
    const cy = d.getUTCFullYear()
    const cm = d.getUTCMonth()
    const cd = d.getUTCDate()
    cells.push({
      iso: `${cy}-${pad2(cm + 1)}-${pad2(cd)}`,
      year: cy,
      month0: cm,
      day: cd,
      inMonth: cy === y && cm === m,
    })
  }
  return cells
}

/**
 * Buffered agenda date range around `(year, month0)`: spans 21 days before the 1st of the month
 * through 35 days after the last day of the month (union the 42-day mini-month grid & visibleDates).
 * Ensures downward scrolling always has >1800px of scrollable tail below month-end so the 1st of
 * the next month smoothly reaches the top sticky edge and triggers seamless month rollover even on
 * tall screens.
 */
export function getAgendaDates(year, month0, visibleDates = []) {
  const y = Math.floor(Number(year))
  const m = Math.floor(Number(month0))
  const grid = getMonthGridDates(y, m)
  const firstOfMonth = `${y}-${pad2(m + 1)}-01`
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
  const lastOfMonth = `${y}-${pad2(m + 1)}-${pad2(lastDay)}`
  const startIso = shiftIsoDate(firstOfMonth, -21)
  const endIso = shiftIsoDate(lastOfMonth, 35)
  const set = new Set()
  for (let iso = startIso; iso <= endIso; iso = shiftIsoDate(iso, 1)) {
    set.add(iso)
  }
  for (const c of grid) set.add(c.iso)
  for (const d of Array.isArray(visibleDates) ? visibleDates : []) {
    if (d) set.add(d)
  }
  return Array.from(set).sort()
}

function localDayStartMs(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''))
  if (!m) return Date.now()
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0).getTime()
}

function localDayEndMs(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''))
  if (!m) return Date.now()
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1, 0, 0, 0, 0).getTime() - 1
}

/**
 * Compute `[rangeStartMs, rangeEndMs]` and `[monthStartMs, monthEndMs]` aligned to local midnights.
 * `monthStartMs..monthEndMs` spans the full buffered `getAgendaDates(miniYear, miniMonth0, dates)`
 * range (`-21d..+35d` around the mini-month union `visibleDates`) so leading/trailing agenda dates
 * always receive Host blocks and pips without blank gaps when scrolling across month boundaries.
 */
export function computeRequestWindowMs(visibleDates, miniYear, miniMonth0) {
  const dates = Array.isArray(visibleDates) && visibleDates.length > 0 ? visibleDates : [toLocalIsoDate()]
  const agendaDates = getAgendaDates(miniYear, miniMonth0, dates)
  const firstAgendaIso = agendaDates[0] || dates[0]
  const lastAgendaIso = agendaDates[agendaDates.length - 1] || dates[dates.length - 1]
  return {
    rangeStartMs: localDayStartMs(dates[0]),
    rangeEndMs: localDayEndMs(dates[dates.length - 1]),
    monthStartMs: localDayStartMs(firstAgendaIso),
    monthEndMs: localDayEndMs(lastAgendaIso),
    tzOffsetMin: new Date().getTimezoneOffset(),
  }
}

export function matchMessageSegment(msg, rawQuery) {
  const q = String(rawQuery || '')
    .trim()
    .toLowerCase()
  if (!q) return true
  const hay = `${(msg && msg.userPreview) || ''}\n${(msg && msg.replyPreview) || ''}`.toLowerCase()
  return hay.includes(q)
}

export function matchScheduleBlock(block, rawQuery) {
  const q = String(rawQuery || '')
    .trim()
    .toLowerCase()
  if (!q) return true
  const hay =
    `${block.title || ''} ${block.snippet || ''} ${block.workspaceName || ''} ${block.sessionTitle || ''}`.toLowerCase()
  if (hay.includes(q)) return true
  if (Array.isArray(block.messages)) {
    for (const m of block.messages) {
      if (matchMessageSegment(m, q)) return true
    }
  }
  return false
}

/**
 * Filter blocks by visible dates, archive/short toggles, phase filter, search query
 * (including inner user messages), and (unless `ignoreWorkspaceVisibility: true`) workspace checkboxes.
 */
export function filterScheduleBlocks(blocks, filters = {}) {
  const list = Array.isArray(blocks) ? blocks : []
  const dateSet = Array.isArray(filters.visibleDates) ? new Set(filters.visibleDates) : null
  const visWs =
    filters.visibleWorkspaces && typeof filters.visibleWorkspaces === 'object' ? filters.visibleWorkspaces : null
  const visPh = filters.visiblePhases && typeof filters.visiblePhases === 'object' ? filters.visiblePhases : null
  const ignoreWs = filters.ignoreWorkspaceVisibility === true
  const includeArchived = filters.includeArchived !== false
  const hideShortBlocks = filters.hideShortBlocks === true
  const q = String(filters.query || '')
    .trim()
    .toLowerCase()

  const out = []
  for (const b of list) {
    if (!b || typeof b !== 'object') continue
    if (dateSet && !dateSet.has(b.date)) continue
    if (!includeArchived && b.archived) continue
    if (hideShortBlocks && b.isShort) continue
    if (!ignoreWs && visWs && Object.hasOwn(visWs, b.workspaceId) && visWs[b.workspaceId] === false) continue
    const pt = b.phaseType || 'none'
    if (visPh && Object.hasOwn(visPh, pt) && visPh[pt] === false) continue
    if (q && !matchScheduleBlock(b, q)) continue
    out.push(b)
  }
  return out
}

/**
 * Derive Mini-Month calendar pips strictly from blocks matching active client filters
 * (workspace checkboxes, phase checkboxes, search query, archive/short toggles), across all loaded dates.
 */
export function buildFilteredMonthPips(blocks, filters = {}) {
  const filtered = filterScheduleBlocks(blocks, Object.assign({}, filters, { visibleDates: null }))
  const byDate = {}
  const seenByDate = new Map()
  for (const b of filtered) {
    if (!b || !b.date) continue
    const date = String(b.date)
    const workspaceId = String(b.workspaceId || '')
    const phaseType = String(b.phaseType || 'none')
    const key = `${workspaceId}|${phaseType}`
    if (!seenByDate.has(date)) {
      seenByDate.set(date, new Set())
      byDate[date] = []
    }
    const set = seenByDate.get(date)
    if (!set.has(key)) {
      set.add(key)
      byDate[date].push({ workspaceId, phaseType })
    }
  }
  return byDate
}

/**
 * Compute workspace IDs that have at least one block in the current visible date window,
 * strictly BEFORE applying `visibleWorkspaces` checkbox filtering (Review Focus #3).
 */
export function getActiveWorkspaceIdsInWindow(blocks, filters = {}) {
  const matching = filterScheduleBlocks(blocks, Object.assign({}, filters, { ignoreWorkspaceVisibility: true }))
  const ids = new Set()
  for (const b of matching) {
    if (b.workspaceId) ids.add(b.workspaceId)
  }
  return ids
}

/**
 * Union overlapping `[startMin, endMin]` intervals per date.
 */
export function computeDurationStats(blocks) {
  const list = Array.isArray(blocks) ? blocks : []
  const byDate = new Map()
  let rawMinutes = 0

  for (const b of list) {
    if (!b || typeof b !== 'object') continue
    const date = String(b.date || '')
    const s = Math.max(0, Math.min(1439, Number(b.startMin) || 0))
    const e = Math.min(1440, Math.max(s + 1, Number(b.endMin) || s + 1))
    rawMinutes += e - s
    if (!byDate.has(date)) byDate.set(date, [])
    byDate.get(date).push([s, e])
  }

  let netMinutes = 0
  for (const intervals of byDate.values()) {
    intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    let curS = intervals[0][0]
    let curE = intervals[0][1]
    for (let i = 1; i < intervals.length; i += 1) {
      const [s, e] = intervals[i]
      if (s <= curE) {
        if (e > curE) curE = e
      } else {
        netMinutes += curE - curS
        curS = s
        curE = e
      }
    }
    netMinutes += curE - curS
  }

  return {
    netMinutes,
    rawMinutes,
    overlapMinutes: Math.max(0, rawMinutes - netMinutes),
  }
}

/**
 * Visual-bottom column packing matching 42px card height (`~40m` at 66px/h).
 */
export function packDayBlocks(items, minVisualMinutes = SCHEDULE_MIN_VISUAL_MINUTES) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return []
  const minVis = Math.max(1, Number(minVisualMinutes) || SCHEDULE_MIN_VISUAL_MINUTES)

  const sorted = list
    .map((item) => {
      const startMin = Math.max(0, Math.min(1439, Number(item.startMin) || 0))
      const endMin = Math.min(1440, Math.max(startMin + 1, Number(item.endMin) || startMin + 1))
      const effEnd = Math.max(endMin, startMin + minVis)
      return { item, startMin, endMin, effEnd }
    })
    .sort(
      (a, b) =>
        a.startMin - b.startMin ||
        b.endMin - b.startMin - (a.endMin - a.startMin) ||
        String(a.item.id || '').localeCompare(String(b.item.id || '')),
    )

  const out = []
  let idx = 0
  while (idx < sorted.length) {
    const cluster = [sorted[idx]]
    let maxEff = sorted[idx].effEnd
    idx += 1
    while (idx < sorted.length && sorted[idx].startMin < maxEff) {
      cluster.push(sorted[idx])
      if (sorted[idx].effEnd > maxEff) maxEff = sorted[idx].effEnd
      idx += 1
    }

    const colEnds = []
    const assigned = []
    for (const entry of cluster) {
      let col = colEnds.findIndex((end) => end <= entry.startMin)
      if (col < 0) {
        col = colEnds.length
        colEnds.push(entry.effEnd)
      } else {
        colEnds[col] = entry.effEnd
      }
      assigned.push({ item: entry.item, col })
    }
    const totalCols = Math.max(1, colEnds.length)
    for (const a of assigned) {
      out.push(Object.assign({}, a.item, { col: a.col, totalCols }))
    }
  }
  return out
}

/**
 * Group sequential blocks of the same session within `gapMinutes` on a single day
 * into a continuous grid container so sequential short chapters never pack side-by-side
 * into narrow staircases. Single-block stretches stay unwrapped (`isComposite: false`).
 */
export function groupDayBlocksForGrid(dayBlocks, gapMinutes = 30) {
  const list = Array.isArray(dayBlocks) ? dayBlocks.filter((b) => b && typeof b === 'object') : []
  if (list.length === 0) return []
  const gap = Math.max(1, Math.floor(Number(gapMinutes) || 30))

  const bySession = new Map()
  const standalone = []
  for (const b of list) {
    const sid = String(b.sessionId || '')
    if (!sid) {
      standalone.push({
        isComposite: false,
        id: String(b.id || ''),
        block: b,
        startMin: Number(b.startMin) || 0,
        endMin: Number(b.endMin) || 1,
      })
      continue
    }
    if (!bySession.has(sid)) bySession.set(sid, [])
    bySession.get(sid).push(b)
  }

  const out = standalone.slice()

  for (const [sid, sessBlocks] of bySession.entries()) {
    const sorted = sessBlocks
      .slice()
      .sort(
        (a, b) =>
          (Number(a.startMin) || 0) - (Number(b.startMin) || 0) ||
          (Number(a.startSeq) || 0) - (Number(b.startSeq) || 0) ||
          String(a.id || '').localeCompare(String(b.id || '')),
      )

    const runs = []
    for (const b of sorted) {
      const prevRun = runs[runs.length - 1]
      if (!prevRun) {
        runs.push([b])
        continue
      }
      const prevEnd = Math.max(...prevRun.map((x) => Number(x._origEndMin ?? x.endMin) || 0))
      const curStart = Number(b._origStartMin ?? b.startMin) || 0
      if (curStart - prevEnd <= gap) {
        prevRun.push(b)
      } else {
        runs.push([b])
      }
    }

    for (const run of runs) {
      if (run.length === 1) {
        const b = run[0]
        out.push({
          isComposite: false,
          id: String(b.id || ''),
          block: b,
          startMin: Number(b.startMin) || 0,
          endMin: Number(b.endMin) || 1,
        })
        continue
      }

      const first = run[0]
      const last = run[run.length - 1]
      const startMin = Math.min(...run.map((b) => Number(b.startMin) || 0))
      const endMin = Math.max(...run.map((b) => Number(b.endMin) || startMin + 1))
      const displayStart = Math.min(...run.map((b) => Number(b._origStartMin ?? b.startMin) || 0))
      const displayEnd = Math.max(...run.map((b) => Number(b._origEndMin ?? b.endMin) || displayStart + 1))

      // Dominant phase weighted by actual duration (prefer non-'none' if tied/present unless all 'none')
      const phaseDurs = new Map()
      let totalTurns = 0
      let isLive = false
      for (const b of run) {
        const pt = String(b.phaseType || 'none')
        const dur = Math.max(1, (Number(b.endMin) || 0) - (Number(b.startMin) || 0))
        phaseDurs.set(pt, (phaseDurs.get(pt) || 0) + dur)
        totalTurns += Math.max(0, Math.floor(Number(b.turnCount) || 0))
        if (b.isLive) isLive = true
      }
      let dominantPhaseType = 'none'
      let bestDur = -1
      for (const [pt, dur] of phaseDurs.entries()) {
        if (pt === 'none') continue
        if (dur > bestDur) {
          bestDur = dur
          dominantPhaseType = pt
        }
      }

      out.push({
        isComposite: true,
        id: `${sid}:grp:${first.date || ''}:${Number(first.startSeq) || 0}-${Number(last.endSeq) || 0}:${run.length}`,
        sessionId: sid,
        sessionTitle: String(first.sessionTitle || ''),
        workspaceId: String(first.workspaceId || ''),
        workspaceName: String(first.workspaceName || ''),
        workspacePath: String(first.workspacePath || ''),
        date: String(first.date || ''),
        startMin,
        endMin,
        displayStart,
        displayEnd,
        dominantPhaseType,
        isLive,
        totalTurns,
        blocks: run,
      })
    }
  }

  out.sort((a, b) => a.startMin - b.startMin || a.id.localeCompare(b.id))
  return out
}

/**
 * Build the 2.5px proportional left accent strip for a multi-chapter composite block.
 * In `phase` mode, renders a vertical `linear-gradient` with exact time-weighted phase bands;
 * in `workspace` mode, returns the solid workspace swatch color.
 */
export function buildCompositeLeftStripBackground(blocks, colorMode, wsColorCss) {
  if (colorMode === 'workspace') return wsColorCss
  const list = Array.isArray(blocks) ? blocks : []
  if (list.length === 0) return 'var(--fm-sched-ph-none)'
  const totalStart = Math.min(...list.map((b) => Number(b.startMin) || 0))
  const totalEnd = Math.max(totalStart + 1, ...list.map((b) => Number(b.endMin) || totalStart + 1))
  const span = totalEnd - totalStart
  const stops = []
  let prevPct = 0
  for (let i = 0; i < list.length; i += 1) {
    const b = list[i]
    const pt = String(b.phaseType || 'none')
    const col = `var(--fm-sched-ph-${pt})`
    const rawStart = Math.max(0, Math.min(100, (((Number(b.startMin) || totalStart) - totalStart) / span) * 100))
    const rawEnd = Math.max(rawStart, Math.min(100, (((Number(b.endMin) || totalEnd) - totalStart) / span) * 100))
    const p1 = i === 0 ? 0 : Math.min(rawStart, prevPct)
    const p2 = i === list.length - 1 ? 100 : Math.max(rawEnd, p1)
    stops.push(`${col} ${p1.toFixed(2)}%`, `${col} ${p2.toFixed(2)}%`)
    prevPct = p2
  }
  return `linear-gradient(to bottom, ${stops.join(', ')})`
}

/**
 * Compute stage-relative coordinates for the chapter hover tooltip, keeping it inside stage bounds.
 */
export function computeHoverTooltipPosition(clientX, clientY, stageRect, opts = {}) {
  const tipW = Number(opts.width) || 264
  const tipH = Number(opts.height) || 92
  const stL = Number(stageRect && stageRect.left) || 0
  const stT = Number(stageRect && stageRect.top) || 0
  const stW = Math.max(tipW + 16, Number(stageRect && stageRect.width) || 900)
  const stH = Math.max(tipH + 16, Number(stageRect && stageRect.height) || 640)

  const relX = (Number(clientX) || stL + 100) - stL
  const relY = (Number(clientY) || stT + 100) - stT
  let left = relX + 12
  let top = relY + 12
  if (left + tipW > stW - 8) left = Math.max(8, relX - tipW - 12)
  if (top + tipH > stH - 8) top = Math.max(8, relY - tipH - 12)
  return { left: Math.round(left), top: Math.round(top) }
}

/**
 * Sort workspaces by `updatedAt` / `createdAt` (null-last) or Chinese-locale `name`.
 */
export function sortScheduleWorkspaces(list, sortKey = 'updatedAt', sortDir = 'desc') {
  const arr = Array.isArray(list) ? list.slice() : []
  const dir = sortDir === 'asc' ? 1 : -1
  const compareName = (a, b) =>
    String((a && a.name) || '').localeCompare(String((b && b.name) || ''), 'zh-CN', {
      numeric: true,
      sensitivity: 'base',
    })

  return arr.sort((a, b) => {
    if (sortKey === 'name') {
      const cmp = compareName(a, b)
      return cmp !== 0 ? cmp * dir : String(a.id || '').localeCompare(String(b.id || ''))
    }
    const av = a && typeof a[sortKey] === 'number' && Number.isFinite(a[sortKey]) ? a[sortKey] : null
    const bv = b && typeof b[sortKey] === 'number' && Number.isFinite(b[sortKey]) ? b[sortKey] : null
    if (av === null && bv === null) return compareName(a, b)
    if (av === null) return 1
    if (bv === null) return -1
    if (av !== bv) return (av - bv) * dir
    return compareName(a, b)
  })
}

/**
 * Compute non-occluding directional popover coordinates relative to `.fm-sched-stage`.
 * Priority: right of block -> left of block -> bottom -> top -> centered fallback.
 */
export function computePopoverPosition(blockRect, stageRect, clickClientX = null, opts = {}) {
  const popW = Number(opts.width) || SCHEDULE_POPOVER_WIDTH
  const popH = Number(opts.height) || SCHEDULE_POPOVER_EST_HEIGHT
  const gap = 10
  const margin = 10

  const stL = Number(stageRect && stageRect.left) || 0
  const stT = Number(stageRect && stageRect.top) || 0
  const stW = Math.max(popW + margin * 2, Number(stageRect && stageRect.width) || 900)
  const stH = Math.max(260, Number(stageRect && stageRect.height) || 640)

  const bL = (Number(blockRect && blockRect.left) || stL + 100) - stL
  const bR = (Number(blockRect && blockRect.right) || bL + 180) - stL
  const bT = (Number(blockRect && blockRect.top) || stT + 100) - stT
  const bB = (Number(blockRect && blockRect.bottom) || bT + 56) - stT
  const bMidY = (bT + bB) / 2
  const bMidX =
    typeof clickClientX === 'number' && Number.isFinite(clickClientX)
      ? Math.max(bL + 12, Math.min(bR - 12, clickClientX - stL))
      : (bL + bR) / 2

  const clampTop = (rawTop) => Math.max(margin, Math.min(stH - popH - margin, rawTop))
  const clampLeft = (rawLeft) => Math.max(margin, Math.min(stW - popW - margin, rawLeft))

  // 1. Right of block
  if (bR + gap + popW <= stW - margin) {
    const left = bR + gap
    const top = clampTop(bMidY - Math.min(popH * 0.35, 140))
    const caretPos = Math.max(24, Math.min(popH - 24, bMidY - top))
    return { left, top, side: 'right', caretPos, origin: `0px ${Math.round(caretPos)}px` }
  }
  // 2. Left of block
  if (bL - gap - popW >= margin) {
    const left = bL - gap - popW
    const top = clampTop(bMidY - Math.min(popH * 0.35, 140))
    const caretPos = Math.max(24, Math.min(popH - 24, bMidY - top))
    return { left, top, side: 'left', caretPos, origin: `${popW}px ${Math.round(caretPos)}px` }
  }
  // 3. Below block
  if (bB + gap + popH <= stH - margin) {
    const left = clampLeft(bMidX - popW / 2)
    const top = bB + gap
    const caretPos = Math.max(28, Math.min(popW - 28, bMidX - left))
    return { left, top, side: 'bottom', caretPos, origin: `${Math.round(caretPos)}px 0px` }
  }
  // 4. Above block
  if (bT - gap - popH >= margin) {
    const left = clampLeft(bMidX - popW / 2)
    const top = bT - gap - popH
    const caretPos = Math.max(28, Math.min(popW - 28, bMidX - left))
    return { left, top, side: 'top', caretPos, origin: `${Math.round(caretPos)}px ${popH}px` }
  }
  // 5. Fallback centered
  return {
    left: Math.max(margin, Math.round((stW - popW) / 2)),
    top: Math.max(margin, Math.round((stH - popH) / 2)),
    side: 'center',
    caretPos: 0,
    origin: 'center center',
  }
}

export function formatMinuteHHMM(min) {
  const clamped = Math.max(0, Math.min(1440, Math.round(Number(min) || 0)))
  const h = Math.floor(clamped / 60)
  const m = clamped % 60
  return `${pad2(h)}:${pad2(m)}`
}

export function formatDurationLabel(minutes) {
  const m = Math.max(0, Math.round(Number(minutes) || 0))
  if (m === 0) return '0m'
  const h = Math.floor(m / 60)
  const rem = m % 60
  if (h <= 0) return `${rem}m`
  if (rem === 0) return `${h}h`
  return `${h}h ${rem}m`
}

export function formatWeekdayZh(iso) {
  const ms = parseIsoDateUtcMs(iso)
  if (!Number.isFinite(ms)) return ''
  return WEEKDAY_ZH[new Date(ms).getUTCDay()]
}

export function formatShortMD(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''))
  if (!m) return String(iso || '')
  return `${Number(m[2])}/${Number(m[3])}`
}

export function formatAgendaDayLabel(iso, todayIso) {
  const diff = diffDaysIso(iso, todayIso)
  if (diff === 0) return '今天'
  if (diff === -1) return '昨天'
  if (diff === 1) return '明天'
  return formatWeekdayZh(iso)
}

export function formatRangeTitle(visibleDates) {
  const dates = Array.isArray(visibleDates) ? visibleDates : []
  if (dates.length === 0) return ''
  const first = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dates[0])
  if (!first) return dates[0]
  if (dates.length === 1) return `${Number(first[2])}月${Number(first[3])}日`
  const last = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dates[dates.length - 1])
  if (!last) return `${Number(first[2])}月${Number(first[3])}日`
  if (first[2] === last[2]) {
    return `${Number(first[2])}月${Number(first[3])}日 – ${Number(last[3])}日`
  }
  return `${Number(first[2])}月${Number(first[3])}日 – ${Number(last[2])}月${Number(last[3])}日`
}

/**
 * Resolve the colored session title for tooltips & scrub popups.
 * Falls back cleanly to `workspaceName` for untitled sessions whose `sessionTitle`
 * is empty or identical to the opening prompt `title`.
 */
export function resolveBlockSessionLabel(block) {
  if (!block || typeof block !== 'object') return ''
  const ws = String(block.workspaceName || '').trim()
  const title = String(block.title || '').trim()
  const sess = String(block.sessionTitle || '').trim()
  if (!sess || sess === title) return ws || sess || title
  return sess
}

/**
 * Resolve the `(primary, alternate, canSwap)` pair for a block's colored header/tag slot:
 * swaps `sessionTitle <-> workspaceName` according to `mode`, deduplicating untitled sessions.
 */
export function resolveBlockLabelPair(block, mode = 'session') {
  if (!block || typeof block !== 'object') return { primary: '', alternate: '', canSwap: false }
  const ws = String(block.workspaceName || '').trim()
  const title = String(block.title || '').trim()
  const sess = String(block.sessionTitle || '').trim()
  if (!sess || sess === title) {
    const fallback = ws || sess || title
    return { primary: fallback, alternate: '', canSwap: false }
  }
  if (!ws || sess === ws) {
    return { primary: sess, alternate: '', canSwap: false }
  }
  if (mode === 'workspace') {
    return { primary: ws, alternate: sess, canSwap: true }
  }
  return { primary: sess, alternate: ws, canSwap: true }
}

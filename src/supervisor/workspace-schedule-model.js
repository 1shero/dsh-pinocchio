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
])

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

export function resolveWsSwatchKey(workspace, wsColorMap) {
  if (!workspace || typeof workspace !== 'object') return SCHEDULE_WS_SWATCHES[0].key
  const map = wsColorMap && typeof wsColorMap === 'object' ? wsColorMap : null
  const byId = map && workspace.id ? map[workspace.id] : ''
  const byPath = map && workspace.path ? map[workspace.path] : ''
  const chosen = byId || byPath
  if (chosen && SCHEDULE_WS_SWATCHES.some((s) => s.key === chosen)) return chosen
  return defaultWsSwatchKey(workspace.path || workspace.id || workspace.name || '')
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

/**
 * Visible ISO date list for `'day'`, `'3day'` (fixed 3-day buckets), or `'week'` (Mon–Sun).
 */
export function getVisibleDates(anchorIso, span, todayIso) {
  const anchor = String(anchorIso || todayIso || toLocalIsoDate())
  const refToday = String(todayIso || toLocalIsoDate())
  if (span === 'day') return [anchor]
  if (span === 'week') {
    const ms = parseIsoDateUtcMs(anchor)
    const dow = Number.isFinite(ms) ? (new Date(ms).getUTCDay() + 6) % 7 : 0
    const mon = shiftIsoDate(anchor, -dow)
    const out = []
    for (let i = 0; i < 7; i += 1) out.push(shiftIsoDate(mon, i))
    return out
  }
  const end = get3DayBucketEnd(anchor, refToday)
  return [shiftIsoDate(end, -2), shiftIsoDate(end, -1), end]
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

/**
 * Filter blocks by visible dates, archive/short toggles, phase filter, search query,
 * and (unless `ignoreWorkspaceVisibility: true`) workspace checkbox visibility.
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
    if (q) {
      const hay = `${b.title || ''} ${b.snippet || ''} ${b.workspaceName || ''} ${b.sessionTitle || ''}`.toLowerCase()
      if (!hay.includes(q)) continue
    }
    out.push(b)
  }
  return out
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

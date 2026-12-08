// Pure formatting, peak/valley calculation, reminder evaluation and record
// filtering helpers for the top-bar balance widget. No module-level mutable state.

const PEAK_HOURS = Object.freeze([Object.freeze([9, 12]), Object.freeze([14, 18])])
const WEEKEND_VALLEY_FROM_SEC = Math.floor(Date.UTC(2026, 7, 22, 16, 0, 0) / 1000)
const HOLIDAY_VALLEY_FROM_SEC = Math.floor(Date.UTC(2026, 8, 18, 16, 0, 0) / 1000)

export const DEFAULT_ALERT_MSG = '当前 DeepSeek 余额已低于 ¥{below}，请及时充值。'
export const DEFAULT_BUDGET_MSG = '今日消费已达到预算 ¥{amount}。'
export const DEFAULT_TOP_UP_URL = 'https://platform.deepseek.com/top_up'

/** Format a numeric balance or consumption value with currency symbol. */
export function formatMoney(value, currency = 'CNY') {
  if (value === null || value === undefined || value === '') return '—'
  const num = Number(value)
  if (!Number.isFinite(num)) return '—'
  const cur = String(currency || 'CNY').toUpperCase()
  const fixed = num.toFixed(2)
  if (cur === 'CNY') return '¥ ' + fixed
  if (cur === 'USD') return '$ ' + fixed
  return fixed + ' ' + cur
}

/** Format a future epoch-second countdown relative to `nowMs`. */
export function formatCountdown(targetSec, nowMs = Date.now()) {
  const target = Number(targetSec)
  const nowSec = Math.floor((Number(nowMs) || 0) / 1000)
  if (!Number.isFinite(target) || !Number.isFinite(nowSec)) return '—'
  const diff = Math.max(0, Math.round(target - nowSec))
  const days = Math.floor(diff / 86400)
  const rem = diff % 86400
  const pad = (n) => String(n).padStart(2, '0')
  const hms = pad(Math.floor(rem / 3600)) + ':' + pad(Math.floor((rem % 3600) / 60)) + ':' + pad(rem % 60)
  return days > 0 ? days + '天 ' + hms : hms
}

/** Beijing YYYY-MM-DD calendar date for a timestamp in ms. */
export function beijingTodayKey(nowMs = Date.now()) {
  const d = new Date(Number(nowMs) + 8 * 3600000)
  if (!Number.isFinite(d.getTime())) return ''
  return d.toISOString().slice(0, 10)
}

/** Compute Beijing-time peak/valley state and next transition timestamp. */
export function computePeakInfo(nowMs = Date.now(), peakHolidays = []) {
  const holidays = new Set(Array.isArray(peakHolidays) ? peakHolidays.map((d) => String(d)) : [])
  const isPeakAt = (sec) => {
    const n = Number(sec)
    if (!Number.isFinite(n)) return false
    const bj = new Date(n * 1000 + 8 * 3600 * 1000)
    if (n >= WEEKEND_VALLEY_FROM_SEC) {
      const dow = bj.getUTCDay()
      if (dow === 0 || dow === 6) return false
    }
    if (n >= HOLIDAY_VALLEY_FROM_SEC && holidays.has(bj.toISOString().slice(0, 10))) return false
    const hour = bj.getUTCHours()
    for (const [start, end] of PEAK_HOURS) {
      if (hour >= start && hour < end) return true
    }
    return false
  }
  const nowSec = Math.floor((Number(nowMs) || Date.now()) / 1000)
  const isPeak = isPeakAt(nowSec)
  let nextChangeAt = null
  const day0 = Math.floor((nowSec + 8 * 3600) / 86400) * 86400
  for (let d = 0; d <= 12 && nextChangeAt === null; d += 1) {
    for (const edge of [0, 9, 12, 14, 18]) {
      const cand = day0 + d * 86400 + edge * 3600 - 8 * 3600
      if (cand <= nowSec + 1) continue
      if (isPeakAt(cand) !== isPeak) {
        nextChangeAt = cand
        break
      }
    }
  }
  return {
    isPeak,
    nextChangeAt,
    label: isPeak ? '高峰时段（峰价）' : '空闲时段（谷价）',
    shortLabel: isPeak ? '峰价' : '谷价',
    changePrefix: isPeak ? '距谷价 ' : '距峰价 ',
  }
}

/** Human-friendly label for DeepSeek model ids (preserving raw id). */
export function usageModelLabel(model) {
  const raw = String(model || '')
  if (!raw) return '未知'
  const k = raw.toLowerCase()
  if (k === 'deepseek-flash') return 'DeepSeek-V4.1-Flash (deepseek-flash)'
  if (k === 'deepseek-v4-flash' || k === 'deepseek-v4-flash-vision-exp') return raw + '（旧名·同 V4.1 Flash）'
  return raw
}

/** Deterministic Beijing YYYY/MM/DD HH:mm:ss string. */
export function formatBeijingDateTime(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n)) return ''
  const d = new Date(n + 8 * 3600000)
  if (!Number.isFinite(d.getTime())) return ''
  const pad = (v) => String(v).padStart(2, '0')
  return (
    d.getUTCFullYear() +
    '/' +
    pad(d.getUTCMonth() + 1) +
    '/' +
    pad(d.getUTCDate()) +
    ' ' +
    pad(d.getUTCHours()) +
    ':' +
    pad(d.getUTCMinutes()) +
    ':' +
    pad(d.getUTCSeconds())
  )
}

/** Compact day label for the 7-day breakdown list. */
export function formatDayLabel(day, today) {
  const text = String(day || '')
  if (!text) return '—'
  const short = text.length >= 10 ? text.slice(5) : text
  return today && text === today ? '今天 (' + short + ')' : short
}

/** Deterministic Beijing HH:mm timestamp for usage event rows. */
export function formatEventTime(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n)) return ''
  const d = new Date(n + 8 * 3600000)
  if (!Number.isFinite(d.getTime())) return ''
  const pad = (v) => String(v).padStart(2, '0')
  return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes())
}

/** Replace `{below}` / `{amount}` placeholders in alert or budget messages. */
export function renderReminderText(template, params = {}) {
  const source = params && typeof params === 'object' ? params : {}
  return String(template || '')
    .replace(/\{below\}/g, source.below !== undefined && source.below !== null ? String(source.below) : '')
    .replace(/\{amount\}/g, source.amount !== undefined && source.amount !== null ? String(source.amount) : '')
}

/**
 * Pure reminder evaluation with deduplication & recovery reset.
 * Budget alerts carry rank 1, low-balance alerts carry rank 2.
 */
export function evaluateReminders({ balance, todayUsage, today, settings, firedState }) {
  const prev = firedState && typeof firedState === 'object' ? firedState : {}
  const nextFiredState = {
    alertKey: prev.alertKey || null,
    budgetKey: prev.budgetKey || null,
  }
  const triggers = []
  const cfg = settings && typeof settings === 'object' ? settings : {}

  const budget = cfg.budget
  const budgetAmt = budget ? Number(budget.amount) : NaN
  if (!budget || !budget.on) {
    nextFiredState.budgetKey = null
  } else if (Number.isFinite(budgetAmt) && budgetAmt > 0 && Number.isFinite(Number(todayUsage))) {
    const used = Number(todayUsage)
    const key = String(today || '') + ':' + String(budgetAmt)
    if (used >= budgetAmt) {
      if (nextFiredState.budgetKey !== key) {
        nextFiredState.budgetKey = key
        triggers.push({
          kind: 'budget',
          rank: 1,
          title: '今日预算提醒',
          text: renderReminderText(budget.msg || DEFAULT_BUDGET_MSG, { amount: budgetAmt }),
          autoClose: Boolean(budget.autoClose),
          ttlSec: Math.max(0, Math.round(Number(budget.ttlSec) || 0)),
          topUpUrl: '',
        })
      }
    } else {
      nextFiredState.budgetKey = null
    }
  }

  const alert = cfg.alert
  const below = alert ? Number(alert.below) : NaN
  if (!alert || !alert.on) {
    nextFiredState.alertKey = null
  } else if (Number.isFinite(below) && Number.isFinite(Number(balance))) {
    const bal = Number(balance)
    const key = String(below)
    if (bal <= below) {
      if (nextFiredState.alertKey !== key) {
        nextFiredState.alertKey = key
        triggers.push({
          kind: 'alert',
          rank: 2,
          title: '余额预警',
          text: renderReminderText(alert.msg || DEFAULT_ALERT_MSG, { below }),
          autoClose: Boolean(alert.autoClose),
          ttlSec: Math.max(0, Math.round(Number(alert.ttlSec) || 0)),
          topUpUrl: typeof alert.topUpUrl === 'string' ? alert.topUpUrl : '',
        })
      }
    } else {
      nextFiredState.alertKey = null
    }
  }

  triggers.sort((a, b) => a.rank - b.rank)
  return { triggers, nextFiredState }
}

/** Aggregate per-model session cost across a slice of daily record summaries. */
export function aggregateModels(daysList) {
  const totals = new Map()
  for (const day of Array.isArray(daysList) ? daysList : []) {
    for (const row of Array.isArray(day && day.models) ? day.models : []) {
      if (!row || !row.model) continue
      const prev = totals.get(row.model) || 0
      totals.set(row.model, prev + (Number(row.cost) || 0))
    }
  }
  return Array.from(totals, ([model, cost]) => ({ model, cost })).sort((a, b) => b.cost - a.cost)
}

/** Group and filter historical daily records & usage events by date or model query. */
export function filterUsageRecords(allDays, allEvents, query = '') {
  const days = Array.isArray(allDays) ? allDays : []
  const events = Array.isArray(allEvents) ? allEvents : []
  const evMap = new Map()
  for (const ev of events) {
    if (!ev) continue
    const day = ev.day || beijingTodayKey(ev.ts)
    if (!day) continue
    const list = evMap.get(day)
    if (list) list.push(ev)
    else evMap.set(day, [ev])
  }

  const ql = String(query || '')
    .trim()
    .toLowerCase()
  const groups = []
  let totalMatchedEvents = 0

  const sortedDays = days
    .slice()
    .sort((a, b) => (String(b.date) < String(a.date) ? -1 : String(b.date) > String(a.date) ? 1 : 0))
  for (const dayObj of sortedDays) {
    const date = String((dayObj && dayObj.date) || '')
    if (!date) continue
    const dayEvents = (evMap.get(date) || []).slice().sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
    if (!ql) {
      groups.push({ day: dayObj, events: dayEvents })
      totalMatchedEvents += dayEvents.length
      continue
    }
    const dateMatched = date.toLowerCase().indexOf(ql) >= 0
    const matchedEvents = dateMatched
      ? dayEvents
      : dayEvents.filter((ev) => {
          const raw = String(ev.model || '')
          return raw.toLowerCase().indexOf(ql) >= 0 || usageModelLabel(raw).toLowerCase().indexOf(ql) >= 0
        })
    if (dateMatched || matchedEvents.length > 0) {
      groups.push({ day: dayObj, events: matchedEvents })
      totalMatchedEvents += matchedEvents.length
    }
  }

  return {
    groups,
    totalMatchedDays: groups.length,
    totalMatchedEvents,
  }
}

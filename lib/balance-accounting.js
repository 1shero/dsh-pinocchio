// Balance observations are not a transaction API. Keep them separate from
// token estimates and require explicit credits/debits for reconciliation.
export const ACCOUNTING_VERSION = 1
const SCALE = 100000000

export function moneyUnits(value) {
  const n = Number(value)
  const units = Math.round(n * SCALE)
  if (!Number.isFinite(n) || !Number.isSafeInteger(units)) throw new Error('金额无效或超出可记账范围')
  return units
}

export function preciseMoney(value) {
  return moneyUnits(value) / SCALE
}

export function addMoney(a, b) {
  return sumMoney([a, b])
}

export function sumMoney(values) {
  let units = 0
  for (const value of values) units += moneyUnits(value)
  if (!Number.isSafeInteger(units)) throw new Error('金额合计超出可记账范围')
  return units / SCALE
}

export function beijingDay(time = Date.now()) {
  const d = new Date(Number(time) + 8 * 3600000)
  if (!Number.isFinite(d.getTime())) throw new Error('无效的观测时间')
  return d.toISOString().slice(0, 10)
}

export function dayOffset(day, offset) {
  return beijingDay(Date.parse(day + 'T00:00:00+08:00') + offset * 86400000)
}

// partialDay is computed from observed gaps against Beijing midnight so partial
// days are visibly marked in the UI without inflating estimates.
const PARTIAL_GAP_MS = 10 * 60 * 1000
function partialDayOf(day, row, now) {
  try {
    const start = Date.parse(String(day) + 'T00:00:00+08:00')
    if (!Number.isFinite(start)) return true
    const end = start + 86400000
    const first = Number(row && row.firstAt)
    const last = Number(row && row.lastAt)
    if (!Number.isFinite(first) || !Number.isFinite(last)) return true
    const beforeGap = first - start
    const afterGap = Number(now) >= end ? end - last : 0
    return beforeGap > PARTIAL_GAP_MS || afterGap > PARTIAL_GAP_MS
  } catch (err) {
    return true
  }
}

export function partialDayInfo(day, row, now = Date.now()) {
  const start = Date.parse(String(day) + 'T00:00:00+08:00')
  const partialDay = partialDayOf(day, row, now)
  const first = Number(row && row.firstAt)
  const last = Number(row && row.lastAt)
  return {
    partialDay,
    observedFromMs: Number.isFinite(first) ? first : null,
    observedToMs: Number.isFinite(last) ? last : null,
    leadingGapMs: Number.isFinite(first) && Number.isFinite(start) ? Math.max(0, first - start) : null,
    trailingGapMs:
      Number.isFinite(last) && Number.isFinite(start) && now >= start + 86400000
        ? Math.max(0, start + 86400000 - last)
        : 0,
  }
}

function currentBook(ledger) {
  const a = ledger.accounting
  return a && a.version === ACCOUNTING_VERSION && a.books && a.books[a.active]
}

function booksOf(ledger) {
  const a = ledger.accounting
  if (!a || a.version !== ACCOUNTING_VERSION || !a.books) return []
  const out = []
  for (const scope of Object.keys(a.books)) {
    const book = a.books[scope]
    if (!book || !book.days) continue
    out.push({ scope, book, active: scope === a.active, lastAt: Number(book.lastAt) || 0 })
  }
  return out
}

export function bookBreakdown(ledger, day) {
  const rows = []
  for (const { scope, book, active, lastAt } of booksOf(ledger)) {
    const row = book.days[day]
    if (!row) continue
    rows.push({
      scope,
      currency: book.currency,
      active,
      lastAt,
      amount: preciseMoney(observedAmount(row)),
      firstObservedAt: row.firstAt,
      lastObservedAt: row.lastAt,
      needsReview: row.creditUnits > (row.correction ? row.correction.creditUnits : 0),
    })
  }
  return rows.sort((a, b) => (a.active === b.active ? b.lastAt - a.lastAt : a.active ? -1 : 1))
}

export function accountingDays(ledger) {
  const set = new Set()
  for (const { book } of booksOf(ledger)) for (const d of Object.keys(book.days || {})) set.add(d)
  return Array.from(set).sort()
}

function observedAmount(day) {
  const c = day.correction
  return (c ? c.amountUnits + day.debitUnits - c.debitUnits : day.debitUnits) / SCALE
}

function revisionOf(ledger, day) {
  return [
    ledger.accounting.active,
    day.day,
    day.firstAt,
    day.lastUnits,
    day.debitUnits,
    day.creditUnits,
    day.revision || 0,
  ].join(':')
}

export function balanceSummary(ledger, day = beijingDay(), now = Date.now()) {
  const book = currentBook(ledger)
  const row = book && book.days && book.days[day]
  if (!row) return null
  const correction = row.correction
  const needsReview = row.creditUnits > (correction ? correction.creditUnits : 0)
  const source = needsReview ? 'balance-needs-review' : correction ? 'balance-corrected' : 'balance-observed'
  return {
    day,
    amount: preciseMoney(observedAmount(row)),
    currency: book.currency,
    source,
    label: needsReview ? '已观测消费 · 待核对余额调整' : correction ? '已校正消费' : '已观测消费',
    firstObservedAt: row.firstAt,
    lastObservedAt: row.lastAt,
    openingBalance: row.openingUnits / SCALE,
    currentBalance: row.lastUnits / SCALE,
    observedDecrease: row.debitUnits / SCALE,
    observedIncrease: row.creditUnits / SCALE,
    needsReview,
    revision: revisionOf(ledger, row),
    ...partialDayInfo(day, row, now),
    credits: correction ? correction.creditsUnits / SCALE : null,
    otherDebits: correction ? correction.otherDebitsUnits / SCALE : null,
    correctedAt: correction ? correction.at : null,
  }
}

// Mutates the caller-owned ledger; this module itself never reads or writes files.
export function observeBalance(ledger, snapshot) {
  const at = Number(snapshot.at ?? Date.now())
  const day = beijingDay(at)
  const units = moneyUnits(snapshot.balance)
  const currency = String(snapshot.currency || 'CNY').toUpperCase()
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('余额币种无效')
  const scope = String(snapshot.scope || 'default')
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(scope)) throw new Error('账户标识无效')
  const context = scope + '-' + currency
  let a = ledger.accounting
  if (!a || a.version !== ACCOUNTING_VERSION) {
    a = ledger.accounting = {
      version: ACCOUNTING_VERSION,
      active: context,
      books: {},
      migratedAt: at,
      legacyHistory: { ...(ledger.history || {}) },
    }
  }
  a.books ||= {}
  let book = a.books[context]
  if (!book) book = a.books[context] = { currency, days: {} }
  // Ignore duplicate/out-of-order samples, including a late sample from yesterday.
  if (book.lastAt != null && at <= book.lastAt) return balanceSummary(ledger, ledger.date, at)
  a.active = context
  let row = book.days[day]
  if (!row) {
    row = book.days[day] = {
      day,
      firstAt: at,
      lastAt: at,
      openingUnits: units,
      lastUnits: units,
      debitUnits: 0,
      creditUnits: 0,
      revision: 0,
      correction: null,
    }
  } else {
    const delta = row.lastUnits - units
    if (delta > 0) row.debitUnits += delta
    if (delta < 0) row.creditUnits -= delta
    row.lastUnits = units
    row.lastAt = at
  }
  book.lastAt = at
  ledger.date = day
  ledger.dayStart = row.openingUnits / SCALE
  ledger.lastBalance = row.lastUnits / SCALE
  const summary = balanceSummary(ledger, day, at)
  ledger.todayUsage = summary.amount
  ledger.history ||= {}
  ledger.history[day] = summary.amount
  return summary
}

function adjustmentUnits(value, required = false) {
  if (value === '' || value === null || value === undefined) {
    if (required) throw new Error('请填写本统计区间的累计到账金额，未充值请填 0')
    return 0
  }
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/.test(String(value))) {
    throw new Error('金额须为非负数，最多保留 8 位小数')
  }
  const units = moneyUnits(value)
  if (units < 0) throw new Error('金额不能为负数')
  return units
}

export function reconcileBalance(ledger, input, now = Date.now()) {
  const day = String(input.day || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('请选择有效的记账日期')
  const book = currentBook(ledger)
  const row = book && book.days && book.days[day]
  if (!row) throw new Error('这一天没有余额观测记录，无法校正')
  if (input.revision !== revisionOf(ledger, row)) {
    const err = new Error('余额或校正记录已更新，请重新打开校正窗口后核对金额')
    err.status = 409
    throw err
  }
  if (input.action !== 'reset' && input.confirmed !== true) {
    throw new Error('请先确认已核对本统计区间的全部余额调整')
  }
  let correction = null
  if (input.action !== 'reset') {
    const creditsUnits = adjustmentUnits(input.credits, true)
    const otherDebitsUnits = adjustmentUnits(input.otherDebits)
    const amountUnits = row.openingUnits + creditsUnits - otherDebitsUnits - row.lastUnits
    if (!Number.isSafeInteger(amountUnits) || amountUnits < 0) {
      throw new Error('校正后消费为负或超出范围，请核对统计起点与累计到账金额')
    }
    correction = {
      at: Number(now),
      creditsUnits,
      otherDebitsUnits,
      amountUnits,
      debitUnits: row.debitUnits,
      creditUnits: row.creditUnits,
    }
  }
  row.correctionLog ||= []
  row.correctionLog.push({ at: Number(now), previous: row.correction, next: correction })
  if (row.correctionLog.length > 50) row.correctionLog.splice(0, row.correctionLog.length - 50)
  row.correction = correction
  row.revision = (row.revision || 0) + 1
  const summary = balanceSummary(ledger, day, now)
  ledger.history ||= {}
  ledger.history[day] = summary.amount
  if (ledger.date === day) ledger.todayUsage = summary.amount
  return summary
}

export function eventEstimate(ledger, day) {
  return sumMoney(
    (Array.isArray(ledger.events) ? ledger.events : []).filter((e) => e.day === day).map((e) => Number(e.cost) || 0),
  )
}

export function daySummary(ledger, day, now = Date.now()) {
  const observed = balanceSummary(ledger, day, now)
  const estimate = eventEstimate(ledger, day)
  const books = bookBreakdown(ledger, day)
  const others = books.filter((b) => !b.active)
  const otherSame = others.filter((b) => !observed || b.currency === observed.currency)
  const common = { eventEstimate: estimate, eventCurrency: 'CNY', bookBreakdown: books, bookCount: books.length }
  if (observed) {
    if (!otherSame.length) return { ...observed, ...common }
    const other = sumMoney(otherSame.map((b) => b.amount))
    const tail =
      others.length > otherSame.length ? '（另有其它币种 ' + (others.length - otherSame.length) + ' 本）' : ''
    return {
      ...observed,
      ...common,
      otherBookAmount: other,
      historyHint: '另有 ' + otherSame.length + ' 个历史记账本（换过 API key）· ' + other.toFixed(2) + tail,
    }
  }
  const fromOther = others[0]
  if (fromOther) {
    return {
      day,
      amount: fromOther.amount,
      currency: fromOther.currency,
      source: 'balance-observed-other-account',
      label: '已观测消费 · 历史账户',
      firstObservedAt: fromOther.firstObservedAt,
      lastObservedAt: fromOther.lastObservedAt,
      needsReview: fromOther.needsReview,
      ...common,
      ...partialDayInfo(day, { firstAt: fromOther.firstObservedAt, lastAt: fromOther.lastObservedAt }, now),
    }
  }
  const history = ledger.accounting ? ledger.accounting.legacyHistory : ledger.history
  const h = history && history[day]
  const hasHistory = typeof h === 'number' && Number.isFinite(h)
  return {
    day,
    amount: hasHistory ? preciseMoney(h) : estimate,
    currency: 'CNY',
    source: hasHistory ? 'legacy' : 'events',
    label: hasHistory ? '旧版记录 · 未校正' : '本地估算',
    partialDay: true,
    ...common,
  }
}

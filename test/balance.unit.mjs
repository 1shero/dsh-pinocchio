// Unit tests for the DeepSeek balance query, peak/valley schedule, ledger
// accounting, legacy migration, session cost tracking, and desktop top-bar UI.
// Pure Node + fake React only; no browser, no network.
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setBalanceActive, balanceActive } from '../lib/balance.js'
import { apply as applyBalanceComponent } from '../lib/balance-component.js'
import {
  ACCOUNTING_VERSION,
  accountingDays,
  balanceSummary,
  bookBreakdown,
  daySummary,
  moneyUnits,
  observeBalance,
  preciseMoney,
  reconcileBalance,
  sumMoney,
} from '../lib/balance-accounting.js'
import { createBalanceService, isPeakTime, nextPeakChangeAt, pickBalanceInfo } from '../lib/balance-service.js'
import {
  computePeakInfo,
  evaluateReminders,
  filterUsageRecords,
  formatCountdown,
  formatMoney,
  renderReminderText,
  usageModelLabel,
} from '../src/desktop/balance-helpers.js'
import { createBalanceWidget } from '../src/desktop/balance-widget.js'
import { createDesktop } from '../src/desktop/desktop.js'

let checks = 0
function ok(label, cond) {
  checks += 1
  assert.ok(cond, label)
}
function eq(actual, expected, label) {
  checks += 1
  assert.deepEqual(actual, expected, label)
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-balance-'))

try {
  // -------------------------------------------------------------------------
  // 1. Optional component toggle
  // -------------------------------------------------------------------------
  const cleanups = []
  setBalanceActive(false)
  eq(balanceActive(), false, 'balance starts inactive when reset')
  applyBalanceComponent({
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
  })
  eq(balanceActive(), true, 'balance component activates flag')
  for (const d of cleanups) d()
  eq(balanceActive(), false, 'balance component disposer resets flag')

  // -------------------------------------------------------------------------
  // 2. Fixed-point accounting, observeBalance, reconcileBalance, multi-book
  // -------------------------------------------------------------------------
  eq(moneyUnits(12.34567891), 1234567891, 'fixed-point 8 decimals')
  eq(preciseMoney(0.1 + 0.2), 0.3, 'preciseMoney avoids float drift')
  eq(sumMoney([0.1, 0.2, 0.05]), 0.35, 'sumMoney avoids float drift')

  const led = { date: '2026-11-24', lastBalance: null, todayUsage: 0, history: {} }
  const t0 = Date.parse('2026-11-24T01:00:00+08:00')
  const s1 = observeBalance(led, { balance: 100, currency: 'CNY', scope: 'key1', at: t0 })
  eq(s1.amount, 0, 'first sample has 0 spend')
  const s2 = observeBalance(led, { balance: 96.5, currency: 'CNY', scope: 'key1', at: t0 + 60000 })
  eq(s2.amount, 3.5, 'decrease accumulates spend')
  eq(s2.needsReview, false, 'no review needed on normal spend')
  const s3 = observeBalance(led, { balance: 146.5, currency: 'CNY', scope: 'key1', at: t0 + 120000 })
  eq(s3.amount, 3.5, 'recharge does not erase previous spend')
  eq(s3.needsReview, true, 'recharge flags needsReview')

  // Revision conflict (409)
  assert.throws(
    () =>
      reconcileBalance(led, {
        day: '2026-11-24',
        revision: 'stale-revision',
        credits: '50',
        otherDebits: '0',
        confirmed: true,
      }),
    (err) => err && err.status === 409,
    'stale revision throws 409',
  )

  // Negative net spend rejection
  assert.throws(
    () =>
      reconcileBalance(led, {
        day: '2026-11-24',
        revision: s3.revision,
        credits: '0',
        otherDebits: '0',
        confirmed: true,
      }),
    /负/,
    'negative net spend is rejected',
  )

  // Valid reconcile: opening 100 + credits 50 - current 146.5 = 3.5
  const rec = reconcileBalance(
    led,
    {
      day: '2026-11-24',
      revision: s3.revision,
      credits: '50',
      otherDebits: '0',
      confirmed: true,
    },
    t0 + 130000,
  )
  eq(rec.amount, 3.5, 'reconcile computes exact spend')
  eq(rec.needsReview, false, 'reconcile clears needsReview')
  eq(rec.source, 'balance-corrected', 'reconcile marks corrected source')

  // Reset reconcile
  const resetRec = reconcileBalance(led, { day: '2026-11-24', revision: rec.revision, action: 'reset' }, t0 + 140000)
  eq(resetRec.source, 'balance-needs-review', 'reset restores review requirement')

  // Multi-book isolation
  observeBalance(led, { balance: 40, currency: 'CNY', scope: 'key2', at: t0 + 150000 })
  observeBalance(led, { balance: 39, currency: 'CNY', scope: 'key2', at: t0 + 160000 })
  const books = bookBreakdown(led, '2026-11-24')
  eq(books.length, 2, 'bookBreakdown isolates both scopes')
  const ds = daySummary(led, '2026-11-24', t0 + 170000)
  eq(ds.amount, 1, 'active book shows key2 spend')
  eq(ds.otherBookAmount, 3.5, 'otherBookAmount tracks key1 spend')
  ok('accountingDays returns 2026-11-24', accountingDays(led).includes('2026-11-24'))
  eq(led.accounting.version, ACCOUNTING_VERSION, 'accounting version matches')

  // -------------------------------------------------------------------------
  // 3. Peak/Valley schedule & pickBalanceInfo
  // -------------------------------------------------------------------------
  // 2026-11-25 is Wednesday: 10:00 Beijing -> Peak; 13:00 Beijing -> Valley; 15:00 -> Peak
  eq(isPeakTime(Date.parse('2026-11-25T10:00:00+08:00') / 1000), true, 'weekday 10:00 is peak')
  eq(isPeakTime(Date.parse('2026-11-25T13:00:00+08:00') / 1000), false, 'weekday 13:00 is valley')
  eq(isPeakTime(Date.parse('2026-11-25T15:00:00+08:00') / 1000), true, 'weekday 15:00 is peak')
  // Weekend: 2026-11-28 is Saturday
  eq(isPeakTime(Date.parse('2026-11-28T10:00:00+08:00') / 1000), false, 'weekend 10:00 is valley')
  // Holiday: 2026-10-01 is Thursday (National Day)
  eq(isPeakTime(Date.parse('2026-10-01T10:00:00+08:00') / 1000), false, 'holiday 2026-10-01 10:00 is valley')
  const nextEdge = nextPeakChangeAt(Date.parse('2026-11-25T10:00:00+08:00') / 1000)
  eq(nextEdge, Date.parse('2026-11-25T12:00:00+08:00') / 1000, 'next peak change from Wed 10:00 is 12:00')

  eq(
    pickBalanceInfo([
      { currency: 'USD', total_balance: '5.00' },
      { currency: 'CNY', total_balance: '12.34' },
    ]).currency,
    'CNY',
    'pickBalanceInfo prefers positive CNY',
  )
  eq(
    pickBalanceInfo([
      { currency: 'CNY', total_balance: '0' },
      { currency: 'USD', total_balance: '8.00' },
    ]).currency,
    'USD',
    'pickBalanceInfo falls back to positive non-CNY before zero CNY',
  )

  // -------------------------------------------------------------------------
  // 4. Legacy migration, corrupt ledger recovery & balance-service API
  // -------------------------------------------------------------------------
  const dshHome1 = path.join(tempRoot, 'dsh-home-1')
  const dataDir1 = path.join(tempRoot, 'data-dir-1')
  fs.mkdirSync(dshHome1, { recursive: true })
  const legacyLedger = {
    date: '2026-11-24',
    lastBalance: 20,
    todayUsage: 1.5,
    history: { '2026-11-23': 2.25 },
    events: [{ ts: t0, day: '2026-11-24', model: 'deepseek-flash', cost: 0.12, tokens: 1000 }],
    settings: { alert: { on: true, below: 3, msg: '自定义低于{below}', autoClose: true, ttlSec: 12 } },
  }
  const legacyArchive = {
    version: 1,
    events: [{ ts: t0 - 86400000 * 100, day: '2026-08-01', model: 'deepseek-flash', cost: 0.5, tokens: 500 }],
    history: {},
  }
  const legacyLedgerFile = path.join(dshHome1, '.dshw-usage.json')
  fs.writeFileSync(legacyLedgerFile, JSON.stringify(legacyLedger), 'utf8')
  fs.writeFileSync(path.join(dshHome1, '.dshw-usage-archive.json'), JSON.stringify(legacyArchive), 'utf8')
  const legacyBefore = fs.readFileSync(legacyLedgerFile, 'utf8')

  let currentNow = Date.parse('2026-11-25T10:30:00+08:00')
  let activeFlag = true
  let apiKeyValue = 'sk-test-123456'
  let fetchCount = 0
  let fetchMode = 'ok' // 'ok' | '500' | '401'
  let apiBalanceVal = '48.50'
  let accountFallbackCalls = 0
  let accountResponse = { status: 'ready', value: [], bonusWallets: [{ balance: '6.25', currency: 'CNY' }] }
  const hostListeners = new Map()

  const svc1 = createBalanceService({
    dataDir: dataDir1,
    dshHome: dshHome1,
    now: () => currentNow,
    isActive: () => activeFlag,
    onHostEvent(name, fn) {
      hostListeners.set(name, fn)
      return () => hostListeners.delete(name)
    },
    getHostService(name) {
      if (name === 'credentials') {
        return {
          async resolve(ref) {
            if (ref === 'DEEPSEEK_API_KEY' && apiKeyValue) return { value: apiKeyValue }
            return null
          },
          async set(ref, val) {
            if (ref === 'DEEPSEEK_API_KEY') apiKeyValue = val
          },
          async unset(ref) {
            if (ref === 'DEEPSEEK_API_KEY') apiKeyValue = ''
          },
        }
      }
      if (name === 'deepseekAccount') {
        return {
          getState: () => ({ userId: 'u-42' }),
          async getBalance() {
            accountFallbackCalls += 1
            return accountResponse
          },
        }
      }
      return null
    },
    async fetchImpl() {
      fetchCount += 1
      if (fetchMode === '500') return { ok: false, status: 500 }
      if (fetchMode === '401') return { ok: false, status: 401 }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            balance_infos: [
              {
                currency: 'CNY',
                total_balance: apiBalanceVal,
                granted_balance: '8.50',
                topped_up_balance: '40.00',
              },
            ],
          }
        },
      }
    },
  })
  svc1.start()

  // Initial fetch triggers migration & fetches API key balance
  const b1 = await svc1.getBalance({ force: false })
  eq(b1.ok, true, 'initial getBalance succeeds')
  eq(b1.totalBalance, 48.5, 'returns API key total balance')
  eq(b1.rechargeBalance, 40, 'returns recharge component')
  eq(b1.bonusBalance, 8.5, 'returns bonus component')
  eq(b1.hasKey, true, 'reports hasKey=true')
  eq(b1.isPeak, true, '10:30 Wed is peak')
  eq(b1.settings.alert.below, 3, 'migrated alert below=3 preserved')
  ok('migrated balance-usage.json exists', fs.existsSync(path.join(dataDir1, 'balance-usage.json')))
  ok('migrated balance-usage-archive.json exists', fs.existsSync(path.join(dataDir1, 'balance-usage-archive.json')))
  eq(fs.readFileSync(legacyLedgerFile, 'utf8'), legacyBefore, 'legacy .dshw-usage.json is untouched')

  // Cached hit within 25s
  const bCached = await svc1.getBalance({ force: false })
  eq(fetchCount, 1, 'within 25s uses memory cache')
  eq(bCached.totalBalance, 48.5, 'cached balance matches')

  // Force refresh bypasses cache & updates spend
  apiBalanceVal = '47.25'
  currentNow += 5000
  const bForced = await svc1.getBalance({ force: true })
  eq(fetchCount, 2, 'force=true bypasses cache')
  eq(bForced.totalBalance, 47.25, 'updated balance returned')
  eq(bForced.todayUsage, 1.25, 'todayUsage reflects 48.50 -> 47.25 spend')

  // Transient 5xx falls back to stale cache when account fallback unavailable
  currentNow += 30000
  fetchMode = '500'
  accountResponse = null
  const bStale = await svc1.getBalance({ force: false })
  eq(bStale.ok, true, '5xx falls back to stale cached balance')
  eq(bStale.stale, true, 'stale flag is true')
  eq(bStale.totalBalance, 47.25, 'stale fallback keeps last known balance')

  // Account login fallback (including bonus-only account) when API key absent
  apiKeyValue = ''
  fetchMode = 'ok'
  accountResponse = { status: 'ready', value: [], bonusWallets: [{ balance: '6.25', currency: 'CNY' }] }
  const keyRemoved = await svc1.saveKey({ remove: true })
  eq(keyRemoved.ok, true, 'saveKey remove succeeds')
  eq(keyRemoved.configured, false, 'key configured becomes false')
  const bAccount = await svc1.getBalance({ force: true })
  eq(bAccount.ok, true, 'account fallback succeeds for bonus-only wallet')
  eq(bAccount.balanceSource, 'account', 'balanceSource is account')
  eq(bAccount.totalBalance, 6.25, 'bonus-only wallet total is 6.25')
  eq(bAccount.hasKey, false, 'hasKey is false after key removal')
  ok('accountFallback was invoked', accountFallbackCalls > 0)

  // Save new API key & verify switch back
  const keySaved = await svc1.saveKey({ keyValue: 'sk-new-999' })
  eq(keySaved.ok, true, 'saveKey set succeeds')
  eq(keySaved.configured, true, 'configured=true')
  const bBackToKey = await svc1.getBalance({ force: false })
  eq(bBackToKey.balanceSource, 'apikey', 're-uses apikey after saveKey')

  // Background session/event accounting (must NOT double-count reasoningTokens)
  const onSessionEvent = hostListeners.get('session/event')
  ok('session/event listener registered', typeof onSessionEvent === 'function')
  // Currently 10:30 Wed = peak -> deepseek-flash hit=0.04, miss=2, out=8 CNY per 1M tokens
  // outputTokens = 1_000_000 (which includes reasoningTokens = 500_000). Cost must be 8.00 + 2.00 + 0.04 = 10.04
  onSessionEvent(
    { id: 'sess-1' },
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        usage: {
          inputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          outputTokens: 1_000_000,
          reasoningTokens: 500_000,
        },
        message: { source: { model: 'deepseek-flash' } },
      },
    },
  )
  onSessionEvent({ id: 'sess-1' }, { type: 'turn/end', data: { turn: 1 } })

  // Inactive guard: events ignored when component disabled
  activeFlag = false
  onSessionEvent(
    { id: 'sess-2' },
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        usage: { inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0 },
        message: { source: { model: 'deepseek-v4-pro' } },
      },
    },
  )
  onSessionEvent({ id: 'sess-2' }, { type: 'turn/end', data: { turn: 1 } })
  activeFlag = true

  const recs = svc1.getRecords()
  eq(recs.ok, true, 'getRecords returns ok')
  eq(recs.today.models.length, 1, 'inactive session event was ignored')
  eq(recs.today.models[0].model, 'deepseek-flash', 'recorded model is deepseek-flash')
  eq(recs.today.models[0].cost, 10.04, 'reasoningTokens was NOT double-counted')

  // Settings save & validation
  const badUrl = svc1.saveSettings({ alert: { topUpUrl: 'javascript:alert(1)' } })
  eq(badUrl.ok, false, 'rejects non-http(s) topUpUrl')
  const badNum = svc1.saveSettings({ budget: { amount: -1 } })
  eq(badNum.ok, false, 'rejects negative budget threshold')
  const goodSettings = svc1.saveSettings({
    alert: { on: true, below: 10, msg: '余额不足 ¥{below}', topUpUrl: '', autoClose: true, ttlSec: 5 },
    budget: { on: true, amount: 25, msg: '今日已超 ¥{amount}', autoClose: false, ttlSec: 8 },
  })
  eq(goodSettings.ok, true, 'saveSettings succeeds')
  eq(goodSettings.settings.alert.below, 10, 'updated alert below saved')
  eq(goodSettings.settings.alert.topUpUrl, '', 'empty topUpUrl allowed')
  eq(goodSettings.settings.budget.amount, 25, 'updated budget amount saved')

  // Adjustments API
  const adjList = await svc1.getAdjustments()
  eq(adjList.ok, true, 'getAdjustments returns days')
  ok(
    'today in adjustments list',
    adjList.days.some((d) => d.day === '2026-11-25'),
  )
  const todayRow = adjList.days.find((d) => d.day === '2026-11-25')
  const adjSave = await svc1.saveAdjustment({
    day: '2026-11-25',
    revision: todayRow.revision,
    action: 'save',
    credits: '0',
    otherDebits: '0',
    confirmed: true,
  })
  eq(adjSave.ok, true, 'saveAdjustment succeeds')

  svc1.dispose()
  ok('dispose unsubscribed host events', !hostListeners.has('session/event'))

  // Corrupt ledger self-healing (.corrupt-*.bak)
  const dataDirCorrupt = path.join(tempRoot, 'data-corrupt')
  fs.mkdirSync(dataDirCorrupt, { recursive: true })
  fs.writeFileSync(path.join(dataDirCorrupt, 'balance-usage.json'), '{not-valid-json', 'utf8')
  const svcCorrupt = createBalanceService({ dataDir: dataDirCorrupt, dshHome: path.join(tempRoot, 'no-dsh') })
  const corruptSettings = svcCorrupt.getSettings()
  eq(corruptSettings.ok, true, 'corrupt ledger recovers with defaults')
  ok(
    'corrupt ledger backed up as .corrupt-*.bak',
    fs
      .readdirSync(dataDirCorrupt)
      .some((name) => name.startsWith('balance-usage.json.corrupt-') && name.endsWith('.bak')),
  )

  // -------------------------------------------------------------------------
  // 5. Client helpers: format, countdown, peak, reminders, record filter
  // -------------------------------------------------------------------------
  eq(formatMoney(12.345, 'CNY'), '¥ 12.35', 'formatMoney CNY')
  eq(formatMoney(5, 'USD'), '$ 5.00', 'formatMoney USD')
  eq(formatMoney(null, 'CNY'), '—', 'formatMoney null')
  eq(formatCountdown(1000 + 3661, 1000 * 1000), '01:01:01', 'formatCountdown HH:mm:ss')
  eq(formatCountdown(1000 + 90000, 1000 * 1000), '1天 01:00:00', 'formatCountdown multi-day')
  eq(usageModelLabel('deepseek-flash'), 'DeepSeek-V4.1-Flash (deepseek-flash)', 'friendly model label')
  eq(renderReminderText('低于 ¥{below}', { below: 5 }), '低于 ¥5', 'renderReminderText {below}')

  const peakNow = computePeakInfo(Date.parse('2026-10-01T10:00:00+08:00'), ['2026-10-01'])
  eq(peakNow.isPeak, false, 'client computePeakInfo respects holiday list')

  const remSettings = {
    alert: {
      on: true,
      below: 5,
      msg: '余额不足 ¥{below}',
      topUpUrl: 'https://platform.deepseek.com/top_up',
      autoClose: false,
      ttlSec: 8,
    },
    budget: { on: true, amount: 10, msg: '消费已达 ¥{amount}', autoClose: true, ttlSec: 6 },
  }
  const r1 = evaluateReminders({
    balance: 4.5,
    todayUsage: 11,
    today: '2026-11-25',
    settings: remSettings,
    firedState: null,
  })
  eq(r1.triggers.length, 2, 'both budget and alert fire')
  eq(r1.triggers[0].kind, 'budget', 'budget has rank 1 priority')
  eq(r1.triggers[1].kind, 'alert', 'alert has rank 2 priority')

  // Dedupe on same values
  const r2 = evaluateReminders({
    balance: 4.0,
    todayUsage: 12,
    today: '2026-11-25',
    settings: remSettings,
    firedState: r1.nextFiredState,
  })
  eq(r2.triggers.length, 0, 'deduplicates already fired reminders')

  // Recovery above threshold resets alert
  const r3 = evaluateReminders({
    balance: 20,
    todayUsage: 12,
    today: '2026-11-25',
    settings: remSettings,
    firedState: r2.nextFiredState,
  })
  eq(r3.triggers.length, 0, 'recovery does not trigger')
  const r4 = evaluateReminders({
    balance: 3,
    todayUsage: 12,
    today: '2026-11-25',
    settings: remSettings,
    firedState: r3.nextFiredState,
  })
  eq(r4.triggers.length, 1, 'alert fires again after recovery and drop')
  eq(r4.triggers[0].kind, 'alert', 're-fired trigger is alert')

  const filtered = filterUsageRecords(
    [
      { date: '2026-11-25', total: 2, currency: 'CNY' },
      { date: '2026-11-24', total: 1, currency: 'CNY' },
    ],
    [
      { ts: t0, day: '2026-11-24', model: 'deepseek-flash', cost: 1 },
      { ts: currentNow, day: '2026-11-25', model: 'deepseek-v4-pro', cost: 2 },
    ],
    '4.1',
  )
  eq(filtered.totalMatchedDays, 1, 'query "4.1" matches deepseek-flash friendly label')
  eq(filtered.groups[0].day.date, '2026-11-24', 'matched day is 2026-11-24')

  // -------------------------------------------------------------------------
  // 6. Client UI & Desktop integration (fake React tree)
  // -------------------------------------------------------------------------
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  })
  function walk(node, out = []) {
    if (!node || typeof node !== 'object') return out
    if (typeof node.type === 'function') {
      return walk(node.type(Object.assign({}, node.props, { children: node.children })), out)
    }
    out.push(node)
    for (const child of node.children || []) walk(child, out)
    return out
  }
  function createFakeReact() {
    let idx = 0
    const states = []
    const refs = []
    const effectRecords = []
    let pendingEffects = []
    return {
      api: {
        useState(init) {
          const i = idx++
          if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
          return [
            states[i],
            (next) => {
              states[i] = typeof next === 'function' ? next(states[i]) : next
            },
          ]
        },
        useRef(init) {
          const i = idx++
          if (!(i in refs)) refs[i] = { current: init }
          return refs[i]
        },
        useEffect(fn, deps) {
          const i = idx++
          const prev = effectRecords[i]
          const changed =
            !prev ||
            !deps ||
            !prev.deps ||
            deps.length !== prev.deps.length ||
            deps.some((d, k) => !Object.is(d, prev.deps[k]))
          if (changed) pendingEffects.push({ i, fn, deps })
        },
        useMemo: (f) => f(),
        useCallback: (f) => f,
      },
      render(comp, props) {
        idx = 0
        pendingEffects = []
        const tree = comp(props)
        const toRun = pendingEffects.slice()
        pendingEffects = []
        for (const item of toRun) {
          const prev = effectRecords[item.i]
          if (prev && typeof prev.cleanup === 'function') prev.cleanup()
          const cleanup = item.fn()
          effectRecords[item.i] = { deps: item.deps, cleanup }
        }
        return tree
      },
      cleanup() {
        for (const rec of effectRecords) if (rec && typeof rec.cleanup === 'function') rec.cleanup()
      },
    }
  }

  // Test Desktop slot visibility & ordering
  const desktopReactDisabled = createFakeReact()
  const rpcCalls = []
  const fakeRpc = async (action, payload) => {
    rpcCalls.push({ action, payload })
    if (action === 'balanceGet') {
      return {
        ok: true,
        totalBalance: 18.88,
        rechargeBalance: 15.0,
        bonusBalance: 3.88,
        currency: 'CNY',
        balanceSource: 'apikey',
        hasKey: true,
        updatedAt: new Date(currentNow).toISOString(),
        isPeak: false,
        peakNextChangeAt: Math.floor(currentNow / 1000) + 3600,
        peakHolidays: ['2026-10-01'],
        todayUsage: 1.23,
        todayUsageCurrency: 'CNY',
        usageLabel: '已观测消费',
        accounting: { needsReview: false, label: '已观测消费' },
        settings: goodSettings.settings,
      }
    }
    if (action === 'balanceRecords') {
      return {
        ok: true,
        today: { total: 1.23, currency: 'CNY', modelTotal: 0.56, models: [{ model: 'deepseek-flash', cost: 0.56 }] },
        days7: [{ date: '2026-11-25', total: 1.23, currency: 'CNY', label: '已观测消费' }],
        total7: 1.23,
        total7Currency: 'CNY',
        all: { days: [], events: [] },
        settings: goodSettings.settings,
      }
    }
    return { ok: true }
  }

  const widgetReact = createFakeReact()
  const closedDesktopMenus = []
  const bw = createBalanceWidget({
    h,
    React: widgetReact.api,
    rpc: fakeRpc,
    closeDesktopMenu: () => closedDesktopMenus.push(true),
  })

  function makeDesktopForInfo(fakeReactObj, infoObj) {
    const state = {
      info: infoObj,
      desktop: { path: 'C:\\Users\\Test\\Desktop', entries: [] },
      windows: [],
      selection: [],
      workspaces: [],
      toasts: [],
      wallpaper: 0,
      debug: false,
      managerOpen: false,
      wmTheme: 'solid',
    }
    return createDesktop({
      h,
      React: fakeReactObj.api,
      useStore: () => state,
      getState: () => state,
      patch: (next) => Object.assign(state, next),
      trace: () => {},
      boot: () => {},
      t: (k) => k,
      textCommands: { textFieldOf: () => null, textMenuItems: () => [] },
      menus: { openEntry: () => {}, entryMenuItems: () => [], blankMenuItems: () => [] },
      WALLPAPERS: 3,
      SHARED_CSS: '',
      DESKTOP_CSS: '',
      TOAST_CSS: '',
      DROP_CSS: '',
      BUILD: 'test',
      toggleDebug: () => {},
      runSelfTest: () => Promise.resolve(),
      cycleWallpaper: () => {},
      copyText: () => Promise.resolve(false),
      balanceWidget: bw,
      closeDesktop: () => {},
      openTrashWindow: () => {},
      openWindow: () => {},
      marquee: { start: () => {}, consumeSuppressedClick: () => false },
      drag: {
        isEmpty: () => true,
        markDesktopTip: () => false,
        showTipAt: () => {},
        hideTip: () => {},
        dropInto: () => {},
      },
      mutations: { commitRename: () => Promise.resolve() },
      selection: { clearSelection: () => {}, selectRangeTo: () => {}, toggleSelected: () => {}, selectOnly: () => {} },
      entryItem: { EntryItem: () => null },
      windowFrame: { WindowFrame: () => null },
      workspacePanel: { WorkspacePanel: () => null },
      workspaceManager: { WorkspaceManager: () => null },
      toggleWorkspaceManager: () => {},
      toggleWorkspaceManagerTheme: () => {},
      uiDialogs: { ContextMenu: () => null, DialogHost: () => null },
    })
  }

  // When info.balance is false, Desktop omits balance entry and makes zero balance RPCs
  const dDisabled = makeDesktopForInfo(desktopReactDisabled, { drives: [], balance: false })
  const disabledNodes = walk(desktopReactDisabled.render(dDisabled.Desktop, {}))
  eq(
    disabledNodes.some((n) => n.props['data-fm-balance-entry'] === '1'),
    false,
    'Desktop hides balance entry when info.balance is false',
  )
  eq(rpcCalls.length, 0, 'disabled Desktop makes no balance RPC calls')
  desktopReactDisabled.cleanup()

  // When info.balance is true, Desktop renders balance entry in the 32px topbar left of Control Center
  const desktopReactEnabled = createFakeReact()
  const dEnabled = makeDesktopForInfo(desktopReactEnabled, { drives: [], balance: true })
  const enabledNodes = walk(desktopReactEnabled.render(dEnabled.Desktop, {}))
  const topbar = enabledNodes.find((n) => n.props.className === 'fm-topbar')
  ok('Desktop has fm-topbar', Boolean(topbar))
  const topbarChildren = walk(topbar)
  const balIdx = topbarChildren.findIndex((n) => n.props['data-fm-balance-entry'] === '1')
  const spacerIdx = topbarChildren.findIndex((n) => n.props.className === 'fm-spacer')
  const ccIdx = topbarChildren.findIndex((n) => n.props['data-fm-control-center-toggle'] === '1')
  ok('balance entry is rendered in topbar', balIdx >= 0)
  ok(
    'balance entry is placed on right side of topbar with promoted brand Control Center on left',
    ccIdx >= 0 && spacerIdx > ccIdx && balIdx > spacerIdx,
  )
  desktopReactEnabled.cleanup()

  // BalanceWidget standalone mount -> left-click (status + force refresh) -> right-click (menu + records)
  widgetReact.render(bw.BalanceWidget, { enabled: true })
  await new Promise((r) => setTimeout(r, 10))
  let tree = widgetReact.render(bw.BalanceWidget, { enabled: true })
  let nodes = walk(tree)
  const entryBtn = nodes.find((n) => n.props['data-fm-balance-entry'] === '1')
  ok('capsule displays initial balance ¥ 18.88', JSON.stringify(entryBtn).includes('¥ 18.88'))

  // Left click triggers force=true refresh and shows status popover
  entryBtn.props.onClick({ stopPropagation: () => {} })
  await new Promise((r) => setTimeout(r, 10))
  tree = widgetReact.render(bw.BalanceWidget, { enabled: true })
  nodes = walk(tree)
  ok(
    'left-click triggered force=true balanceGet',
    rpcCalls.some((c) => c.action === 'balanceGet' && c.payload && c.payload.force === true),
  )
  const statusPop = nodes.find((n) => n.props['data-fm-balance-popover'] === 'status')
  ok('left-click opens status popover', Boolean(statusPop))
  const statusText = JSON.stringify(statusPop)
  ok('status popover displays today consumption', statusText.includes('¥ 1.23'))
  ok('status popover displays peak/valley schedule', statusText.includes('谷价') || statusText.includes('峰价'))

  // Right click opens accounting & options menu popover and triggers balanceRecords
  const entryBtn2 = nodes.find((n) => n.props['data-fm-balance-entry'] === '1')
  entryBtn2.props.onContextMenu({ preventDefault: () => {}, stopPropagation: () => {} })
  await new Promise((r) => setTimeout(r, 10))
  tree = widgetReact.render(bw.BalanceWidget, { enabled: true })
  nodes = walk(tree)
  ok(
    'right-click triggered balanceRecords',
    rpcCalls.some((c) => c.action === 'balanceRecords'),
  )
  const menuPop = nodes.find((n) => n.props['data-fm-balance-popover'] === 'menu')
  ok('right-click opens accounting & options menu', Boolean(menuPop))
  const menuText = JSON.stringify(menuPop)
  ok(
    'menu displays alert/budget/reconcile/key options',
    menuText.includes('余额预警') &&
      menuText.includes('今日预算') &&
      menuText.includes('余额校正') &&
      menuText.includes('API Key'),
  )
  ok(
    'menu displays today models & 7-day records & more button',
    menuText.includes('本机模型费用') && menuText.includes('近 7 天使用记录') && menuText.includes('更多消费记录…'),
  )

  widgetReact.cleanup()
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}

console.log('balance unit: ' + checks + ' checks passed')

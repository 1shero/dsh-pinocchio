/**
 * Host-side DeepSeek balance query, peak/valley schedule, ledger accounting,
 * reconciliation and alert/budget settings service.
 *
 * Dual-route balance fetch:
 * 1) `DEEPSEEK_API_KEY` via `credentials` service -> `https://api.deepseek.com/user/balance`
 * 2) Fallback `deepseekAccount` Host login session -> `getBalance`
 *
 * Storage lives under DATA_DIR (`balance-usage.json` & `balance-usage-archive.json`)
 * with one-time read-only migration from legacy `$DSH_HOME/.dshw-usage.json`
 * so both plugins never double-write the same file.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import dns from 'node:dns'
import { createHash } from 'node:crypto'
import { touchMapLru, pruneMapByTtl } from './bounded-map.js'

const MAX_TURN_AGGS = 500
const TURN_AGG_TTL_MS = 24 * 60 * 60 * 1000
import {
  preciseMoney,
  addMoney,
  sumMoney,
  beijingDay,
  dayOffset,
  observeBalance,
  balanceSummary,
  daySummary,
  accountingDays,
  reconcileBalance,
} from './balance-accounting.js'

// Prefer IPv4 so undici fetch does not stall on broken AAAA routes.
try {
  dns.setDefaultResultOrder('ipv4first')
} catch {
  /* Best effort. */
}

export const BALANCE_URL = 'https://api.deepseek.com/user/balance'
export const BALANCE_TTL_MS = 25000
export const ACCOUNT_FALLBACK_MS = 5000
export const API_KEY_REF = 'DEEPSEEK_API_KEY'

// Beijing weekday peak hours: 9:00-12:00 and 14:00-18:00.
export const PEAK_HOURS = [
  [9, 12],
  [14, 18],
]

// CNY per million tokens: [off-peak, peak].
export const BASE_PRICE = { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] }
export const PRO_PRICE = { hit: [0.15, 0.3], miss: [4.5, 9.0], out: [13.5, 27.0] }
export const PRICING = {
  'deepseek-flash': BASE_PRICE,
  'deepseek-v4-flash-vision-exp': BASE_PRICE,
  'deepseek-v4-flash': BASE_PRICE,
  'deepseek-v4-pro': PRO_PRICE,
  _default: BASE_PRICE,
}

export const WEEKEND_VALLEY_FROM_SEC = Math.floor(Date.UTC(2026, 7, 22, 16, 0, 0) / 1000)
export const HOLIDAY_VALLEY = {
  '2026-01-01': 1,
  '2026-01-02': 1,
  '2026-01-03': 1,
  '2026-02-15': 1,
  '2026-02-16': 1,
  '2026-02-17': 1,
  '2026-02-18': 1,
  '2026-02-19': 1,
  '2026-02-20': 1,
  '2026-02-21': 1,
  '2026-02-22': 1,
  '2026-02-23': 1,
  '2026-04-04': 1,
  '2026-04-05': 1,
  '2026-04-06': 1,
  '2026-05-01': 1,
  '2026-05-02': 1,
  '2026-05-03': 1,
  '2026-05-04': 1,
  '2026-05-05': 1,
  '2026-06-19': 1,
  '2026-06-20': 1,
  '2026-06-21': 1,
  '2026-09-25': 1,
  '2026-09-26': 1,
  '2026-09-27': 1,
  '2026-10-01': 1,
  '2026-10-02': 1,
  '2026-10-03': 1,
  '2026-10-04': 1,
  '2026-10-05': 1,
  '2026-10-06': 1,
  '2026-10-07': 1,
}
export const HOLIDAY_VALLEY_FROM_SEC = Math.floor(Date.UTC(2026, 8, 18, 16, 0, 0) / 1000)
export const HOLIDAY_VALLEY_LIST = Object.keys(HOLIDAY_VALLEY).sort()

export function priceFor(model) {
  const m = String(model || '').toLowerCase()
  for (const key of Object.keys(PRICING)) {
    if (key === '_default') continue
    if (m.indexOf(key) !== -1) return PRICING[key]
  }
  return PRICING._default
}

function isHolidayValley(bjDate) {
  try {
    return Boolean(HOLIDAY_VALLEY[bjDate.toISOString().slice(0, 10)])
  } catch {
    return false
  }
}

export function isPeakTime(timeSec) {
  if (!Number.isFinite(Number(timeSec))) return false
  const n = Number(timeSec)
  const bj = new Date(n * 1000 + 8 * 3600 * 1000)
  if (n >= WEEKEND_VALLEY_FROM_SEC) {
    const dow = bj.getUTCDay()
    if (dow === 0 || dow === 6) return false
  }
  if (n >= HOLIDAY_VALLEY_FROM_SEC && isHolidayValley(bj)) return false
  const hour = bj.getUTCHours()
  for (const [start, end] of PEAK_HOURS) {
    if (hour >= start && hour < end) return true
  }
  return false
}

export function nextPeakChangeAt(timeSec) {
  const n = Number(timeSec)
  if (!Number.isFinite(n)) return null
  const cur = isPeakTime(n)
  const day0 = Math.floor((n + 8 * 3600) / 86400) * 86400
  for (let d = 0; d <= 12; d += 1) {
    for (const edge of [0, 9, 12, 14, 18]) {
      const cand = day0 + d * 86400 + edge * 3600 - 8 * 3600
      if (cand <= n + 1) continue
      if (isPeakTime(cand) !== cur) return cand
    }
  }
  return null
}

export function pickBalanceInfo(infos) {
  if (!Array.isArray(infos) || infos.length === 0) return null
  const num = (x) => (x && x.total_balance !== undefined ? Number(x.total_balance) : NaN)
  return (
    infos.find((x) => x && x.currency === 'CNY' && num(x) > 0) ||
    infos.find((x) => num(x) > 0) ||
    infos.find((x) => x && x.currency === 'CNY') ||
    infos[0]
  )
}

export function defaultBalanceSettings() {
  return {
    alert: {
      on: true,
      below: 5,
      msg: '当前 DeepSeek 余额已低于 ¥{below}，请及时充值。',
      topUpUrl: 'https://platform.deepseek.com/top_up',
      autoClose: false,
      ttlSec: 8,
    },
    budget: {
      on: true,
      amount: 10,
      msg: '今日消费已达到预算 ¥{amount}。',
      autoClose: false,
      ttlSec: 8,
    },
  }
}

function defaultDataDir() {
  const base = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), '.local', 'share')
  return path.join(base, 'dsh-pinocchio')
}

function defaultDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function raceTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve({ __timeout: true })
    }, ms)
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

function ledgerIo(operation) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return operation()
    } catch (err) {
      if (attempt >= 5 || !err || !['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1))
    }
  }
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    try {
      return AbortSignal.timeout(ms)
    } catch {
      return undefined
    }
  }
  return undefined
}

function sha256Tag(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 24)
}

function sanitizeHttpUrl(raw) {
  const text = String(raw == null ? '' : raw).trim()
  if (!text) return { ok: true, value: '' }
  if (text.length > 300) return { ok: false, error: '充值链接长度不能超过 300 字符' }
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: '充值链接仅支持 http:// 或 https://' }
    }
    return { ok: true, value: text }
  } catch {
    return { ok: false, error: '充值链接格式无效' }
  }
}

function mergeAlertSection(def, raw, withTopUp) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const numField = withTopUp ? 'below' : 'amount'
  const threshold = Number(src[numField])
  const ttl = Number(src.ttlSec)
  const out = {
    on: typeof src.on === 'boolean' ? src.on : def.on,
    [numField]: Number.isFinite(threshold) && threshold >= 0 ? threshold : def[numField],
    msg: typeof src.msg === 'string' && src.msg.trim() ? src.msg.trim().slice(0, 300) : def.msg,
    autoClose: typeof src.autoClose === 'boolean' ? src.autoClose : def.autoClose,
    ttlSec: Number.isFinite(ttl) && ttl >= 0 ? Math.min(86400, Math.round(ttl)) : def.ttlSec,
  }
  if (withTopUp) {
    if (src.topUpUrl === '') {
      out.topUpUrl = ''
    } else if (typeof src.topUpUrl === 'string') {
      const check = sanitizeHttpUrl(src.topUpUrl)
      out.topUpUrl = check.ok ? check.value : def.topUpUrl
    } else {
      out.topUpUrl = def.topUpUrl
    }
  }
  return out
}

function validateAlertPatch(current, patch, withTopUp) {
  const src = patch && typeof patch === 'object' ? patch : {}
  const numField = withTopUp ? 'below' : 'amount'
  const next = { ...current }
  if (src.on !== undefined) next.on = Boolean(src.on)
  if (src[numField] !== undefined) {
    const val = Number(src[numField])
    if (!Number.isFinite(val) || val < 0) {
      return { ok: false, error: (withTopUp ? '余额预警阈值' : '今日预算阈值') + '必须是非负数字' }
    }
    next[numField] = val
  }
  if (src.msg !== undefined) {
    const msg = String(src.msg == null ? '' : src.msg).trim()
    if (msg.length > 300) return { ok: false, error: '提醒文案长度不能超过 300 字符' }
    next.msg = msg || defaultBalanceSettings()[withTopUp ? 'alert' : 'budget'].msg
  }
  if (withTopUp && src.topUpUrl !== undefined) {
    const urlCheck = sanitizeHttpUrl(src.topUpUrl)
    if (!urlCheck.ok) return urlCheck
    next.topUpUrl = urlCheck.value
  }
  if (src.autoClose !== undefined) next.autoClose = Boolean(src.autoClose)
  if (src.ttlSec !== undefined) {
    const ttl = Number(src.ttlSec)
    if (!Number.isFinite(ttl) || ttl < 0 || ttl > 86400) {
      return { ok: false, error: '自动关闭秒数须在 0–86400 之间' }
    }
    next.ttlSec = Math.round(ttl)
  }
  return { ok: true, value: next }
}

/**
 * Create the Host balance query & accounting service.
 */
export function createBalanceService(deps = {}) {
  const dataDir = typeof deps.dataDir === 'string' && deps.dataDir ? deps.dataDir : defaultDataDir()
  const dshHome = typeof deps.dshHome === 'string' && deps.dshHome ? deps.dshHome : defaultDshHome()
  const getHostService = typeof deps.getHostService === 'function' ? deps.getHostService : () => null
  const onHostEvent = typeof deps.onHostEvent === 'function' ? deps.onHostEvent : () => () => {}
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch
  const isActive = typeof deps.isActive === 'function' ? deps.isActive : () => true
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}

  const ledgerPath = path.join(dataDir, 'balance-usage.json')
  const archivePath = path.join(dataDir, 'balance-usage-archive.json')
  const legacyLedgerPath = path.join(dshHome, '.dshw-usage.json')
  const legacyArchivePath = path.join(dshHome, '.dshw-usage-archive.json')

  let migrated = false
  let balanceCache = null // { at, payload, hasKey }
  let balanceInFlight = null
  const turnAggs = new Map()
  const disposers = []
  let started = false

  function log(event, extra = {}) {
    try {
      onLog(Object.assign({ event }, extra))
    } catch {
      /* Logging must never break balance service. */
    }
  }

  function todayKey() {
    return beijingDay(now())
  }

  function freshUsageLedger() {
    return { date: todayKey(), lastBalance: null, todayUsage: 0, history: {} }
  }

  function atomicWriteJson(targetPath, dataObj) {
    const body = typeof dataObj === 'string' ? dataObj : JSON.stringify(dataObj)
    const dir = path.dirname(targetPath)
    ledgerIo(() => fs.mkdirSync(dir, { recursive: true }))
    const temp = targetPath + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 7)
    try {
      ledgerIo(() => fs.writeFileSync(temp, body, 'utf8'))
      ledgerIo(() => fs.renameSync(temp, targetPath))
      return true
    } catch (err) {
      try {
        if (fs.existsSync(temp)) fs.unlinkSync(temp)
      } catch {
        /* Cleanup best effort. */
      }
      log('balance-write-error', {
        path: path.basename(targetPath),
        code: err && err.code,
        message: err && err.message,
      })
      return false
    }
  }

  function ensureMigrated() {
    if (migrated) return
    migrated = true
    try {
      ledgerIo(() => fs.mkdirSync(dataDir, { recursive: true }))
      if (!fs.existsSync(ledgerPath) && fs.existsSync(legacyLedgerPath)) {
        const raw = ledgerIo(() => fs.readFileSync(legacyLedgerPath, 'utf8'))
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && typeof parsed.date === 'string') {
          atomicWriteJson(ledgerPath, raw)
          log('balance-migrated-legacy-ledger', { from: legacyLedgerPath })
        }
      }
      if (!fs.existsSync(archivePath) && fs.existsSync(legacyArchivePath)) {
        const rawArchive = ledgerIo(() => fs.readFileSync(legacyArchivePath, 'utf8'))
        const parsedArchive = JSON.parse(rawArchive)
        if (parsedArchive && typeof parsedArchive === 'object') {
          atomicWriteJson(archivePath, rawArchive)
          log('balance-migrated-legacy-archive', { from: legacyArchivePath })
        }
      }
    } catch (err) {
      log('balance-migration-error', { message: String((err && err.message) || err).slice(0, 160) })
    }
  }

  function ledgerBackupCorrupt(p, why) {
    try {
      const bak = p + '.corrupt-' + now() + '.bak'
      ledgerIo(() => fs.renameSync(p, bak))
      log('balance-ledger-corrupt', { why, backup: path.basename(bak) })
    } catch (err) {
      log('balance-ledger-backup-failed', { why, message: String((err && err.message) || err).slice(0, 120) })
    }
  }

  function readUsageLedger() {
    ensureMigrated()
    let raw = null
    try {
      raw = ledgerIo(() => fs.readFileSync(ledgerPath, 'utf8'))
    } catch (err) {
      if (err && err.code === 'ENOENT') return freshUsageLedger()
      ledgerBackupCorrupt(ledgerPath, (err && err.code) || 'read-error')
      return freshUsageLedger()
    }
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && typeof parsed.date === 'string') return parsed
      ledgerBackupCorrupt(ledgerPath, 'bad-structure')
      return freshUsageLedger()
    } catch {
      ledgerBackupCorrupt(ledgerPath, 'bad-json')
      return freshUsageLedger()
    }
  }

  function writeUsageLedger(led) {
    ensureMigrated()
    return atomicWriteJson(ledgerPath, led)
  }

  function readUsageArchive() {
    ensureMigrated()
    try {
      const j = JSON.parse(ledgerIo(() => fs.readFileSync(archivePath, 'utf8')))
      if (j && typeof j === 'object') return j
    } catch {
      /* Missing or invalid archive falls back to empty. */
    }
    return { version: 1, events: [], history: {} }
  }

  function pruneLedgerUsage(led) {
    try {
      const ev = Array.isArray(led.events) ? led.events : []
      const hist = led.history && typeof led.history === 'object' ? led.history : {}
      const today = todayKey()
      const dateCut90 = dayOffset(today, -90)
      const dateCut365 = dayOffset(today, -365)
      const keepEv = []
      const dropEv = []
      for (const e of ev) {
        const day = String((e && e.day) || '')
        if (day && day < dateCut90) dropEv.push(e)
        else keepEv.push(e)
      }
      if (keepEv.length > 20000) {
        const extra = keepEv.length - 20000
        for (const e of keepEv.splice(0, extra)) dropEv.push(e)
      }
      const dropHist = {}
      let histDropped = 0
      for (const day of Object.keys(hist)) {
        if (String(day) < dateCut365) {
          dropHist[day] = hist[day]
          delete hist[day]
          histDropped += 1
        }
      }
      if (!dropEv.length && !histDropped) return false
      const ar = readUsageArchive()
      ar.events = Array.isArray(ar.events) ? ar.events : []
      for (const e of dropEv) ar.events.push(e)
      if (ar.events.length > 200000) ar.events.splice(0, ar.events.length - 200000)
      ar.history = Object.assign({}, ar.history || {}, dropHist)
      ar.updatedAt = new Date(now()).toISOString()
      if (!atomicWriteJson(archivePath, ar)) return false
      led.events = keepEv
      led.history = hist
      return true
    } catch {
      return false
    }
  }

  function readAlertSettingsFromLedger(led) {
    const defs = defaultBalanceSettings()
    const raw = led && led.settings && typeof led.settings === 'object' ? led.settings : {}
    return {
      alert: mergeAlertSection(defs.alert, raw.alert, true),
      budget: mergeAlertSection(defs.budget, raw.budget, false),
    }
  }

  function readAlertSettings() {
    return readAlertSettingsFromLedger(readUsageLedger())
  }

  function getSettings() {
    return { ok: true, settings: readAlertSettings() }
  }

  function saveSettings(patch) {
    const src = patch && typeof patch === 'object' ? patch : {}
    const led = readUsageLedger()
    led.settings = led.settings && typeof led.settings === 'object' ? led.settings : {}
    const current = readAlertSettingsFromLedger(led)
    const defs = defaultBalanceSettings()

    if (src.reset === true) {
      led.settings.alert = defs.alert
      led.settings.budget = defs.budget
    } else {
      if (src.alert !== undefined) {
        if (src.alert && src.alert.reset === true) {
          led.settings.alert = defs.alert
        } else {
          const check = validateAlertPatch(current.alert, src.alert, true)
          if (!check.ok) return check
          led.settings.alert = check.value
        }
      }
      if (src.budget !== undefined) {
        if (src.budget && src.budget.reset === true) {
          led.settings.budget = defs.budget
        } else {
          const check = validateAlertPatch(current.budget, src.budget, false)
          if (!check.ok) return check
          led.settings.budget = check.value
        }
      }
    }
    if (!writeUsageLedger(led)) return { ok: false, error: '保存失败，请检查数据目录写入权限' }
    return { ok: true, settings: readAlertSettingsFromLedger(led) }
  }

  async function fetchApiKeyBalance(cred) {
    if (typeof fetchImpl !== 'function') {
      return { ok: false, code: 'NO_FETCH', transient: false, error: '当前运行环境不支持网络请求' }
    }
    let lastErr = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let res
      try {
        res = await fetchImpl(BALANCE_URL, {
          headers: { Authorization: 'Bearer ' + cred.value },
          signal: timeoutSignal(8000),
        })
      } catch (err) {
        lastErr = err
        if (attempt === 0) await delay(500)
        continue
      }
      if (!res.ok) {
        lastErr = new Error('HTTP ' + res.status)
        if (res.status < 500) break
        if (attempt === 0) await delay(500)
        continue
      }
      let data
      try {
        data = await res.json()
      } catch {
        return { ok: false, code: 'PARSE', transient: false, error: '余额接口返回不是合法 JSON' }
      }
      const info = pickBalanceInfo(data && data.balance_infos)
      if (!info || info.total_balance === undefined || !Number.isFinite(Number(info.total_balance))) {
        return { ok: false, code: 'SHAPE', transient: false, error: '余额接口返回结构异常' }
      }
      const numOr = (x) => {
        if (x === null || x === undefined || x === '') return null
        const n = Number(x)
        return Number.isFinite(n) ? n : null
      }
      return {
        ok: true,
        totalBalance: Number(info.total_balance),
        bonusBalance: numOr(info.granted_balance),
        rechargeBalance: numOr(info.topped_up_balance),
        accountTag: sha256Tag(cred.value),
        currency: String(info.currency || 'CNY').toUpperCase(),
        balanceSource: 'apikey',
        updatedAt: new Date(now()).toISOString(),
      }
    }
    const transient = !(lastErr && /^HTTP 4\d\d/.test(lastErr.message))
    return {
      ok: false,
      code: 'HTTP',
      transient,
      error: '余额接口请求失败: ' + String((lastErr && lastErr.message) || lastErr).slice(0, 200),
    }
  }

  async function fetchAccountBalance() {
    let diag = ''
    let account = null
    try {
      account = getHostService('deepseekAccount')
    } catch {
      account = null
    }
    if (!account || typeof account.getBalance !== 'function') {
      return { ok: false, diag: '当前 DSH 没有账号服务' }
    }
    let accountId = null
    try {
      const accState = typeof account.getState === 'function' ? account.getState() : null
      accountId = (accState && (accState.userId || (accState.profile && accState.profile.userId))) || null
    } catch {
      accountId = null
    }
    let result = null
    try {
      result = await raceTimeout(
        account.getBalance({
          version: String(process.env.DSH_CLIENT_VERSION || process.env.DSH_VERSION || '') || 'unknown',
          locale: String(process.env.DSH_LOCALE || '') || 'zh_CN',
          timezoneOffsetSeconds: -new Date(now()).getTimezoneOffset() * 60,
        }),
        ACCOUNT_FALLBACK_MS,
      )
    } catch (err) {
      return { ok: false, diag: '账号余额接口调用失败: ' + String((err && err.message) || err).slice(0, 120) }
    }
    if (result && result.__timeout) return { ok: false, diag: '账号余额请求超时', transient: true }
    if (!result) return { ok: false, diag: '未登录 DeepSeek 账号（没有账号凭据）' }
    if (result.status !== 'ready') {
      return { ok: false, diag: '账号余额接口未就绪（' + String(result.status || 'unknown') + '）' }
    }
    const accNum = (v) => {
      if (v === null || v === undefined || v === '') return null
      const n = Number(v)
      return Number.isFinite(n) ? n : null
    }
    const normRaw = Array.isArray(result.value) ? result.value : []
    const bonusRaw = Array.isArray(result.bonusWallets) ? result.bonusWallets : []
    const usable = (list) => list.filter((w) => w && accNum(w.balance) !== null)
    const normWallets = usable(normRaw)
    const bonusWallets = usable(bonusRaw)
    const allWallets = normWallets.concat(bonusWallets)
    if (allWallets.length === 0) {
      diag = normRaw.length || bonusRaw.length ? '钱包字段不可用' : '账号没有余额钱包'
      return { ok: false, diag }
    }
    const curOf = (w) => String((w && w.currency) || 'CNY').toUpperCase()
    const nonzero = allWallets.filter((w) => Number(w.balance) > 0)
    const curPick =
      nonzero.find((w) => curOf(w) === 'CNY') ||
      nonzero[0] ||
      allWallets.find((w) => curOf(w) === 'CNY') ||
      allWallets[0]
    const currency = curOf(curPick)
    const sumOf = (list) =>
      list
        .filter((w) => w && curOf(w) === currency && accNum(w.balance) !== null)
        .reduce((s, w) => s + Number(w.balance), 0)
    const recharge = sumOf(normWallets)
    const bonus = sumOf(bonusWallets)
    return {
      ok: true,
      payload: {
        ok: true,
        totalBalance: Number((recharge + bonus).toFixed(6)),
        rechargeBalance: Number(recharge.toFixed(6)),
        bonusBalance: Number(bonus.toFixed(6)),
        currency,
        balanceSource: 'account',
        accountTag: sha256Tag('dsh-account:' + (accountId === null ? 'default' : String(accountId))),
        updatedAt: new Date(now()).toISOString(),
      },
    }
  }

  async function accountFallback(keyErr, hasKey) {
    const accRes = await fetchAccountBalance()
    if (accRes && accRes.ok && accRes.payload) {
      return { ...accRes.payload, hasKey }
    }
    const keyPart = keyErr
      ? 'API key 路：' + String(keyErr.error || keyErr.code || '失败').slice(0, 160)
      : '未配置 DEEPSEEK_API_KEY'
    const transient = Boolean((keyErr && keyErr.transient) || (accRes && accRes.transient))
    return {
      ok: false,
      code: keyErr ? 'BOTH_FAILED' : 'NO_KEY',
      transient,
      hasKey,
      error: keyPart + '；账号登录路：' + ((accRes && accRes.diag) || '拿不到余额'),
    }
  }

  async function resolveApiKey() {
    const credSvc = getHostService('credentials')
    if (!credSvc || typeof credSvc.resolve !== 'function') return { cred: null, err: null }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const cred = await credSvc.resolve(API_KEY_REF)
        if (cred && cred.value) return { cred, err: null }
        return { cred: null, err: null }
      } catch (err) {
        if (attempt === 0) {
          await delay(700)
          continue
        }
        return {
          cred: null,
          err: {
            code: 'NO_KEY',
            transient: true,
            error: '凭据读取失败: ' + String((err && err.message) || err).slice(0, 160),
          },
        }
      }
    }
    return { cred: null, err: null }
  }

  async function fetchBalance() {
    const { cred, err } = await resolveApiKey()
    if (err) return accountFallback(err, false)
    if (!cred) return accountFallback(null, false)
    const apiRes = await fetchApiKeyBalance(cred)
    if (apiRes.ok) return { ...apiRes, hasKey: true }
    return accountFallback(apiRes, true)
  }

  function recordLedgerUsage(currentBalance, currency, scope, at) {
    const led = readUsageLedger()
    observeBalance(led, { balance: currentBalance, currency, scope, at })
    pruneLedgerUsage(led)
    if (!writeUsageLedger(led)) throw new Error('账本保存失败，请检查数据目录写入权限')
    return led
  }

  function publicBalance(payload, hasKeyOverride) {
    const { accountTag: _tag, transient: _tr, ...visible } = payload || {}
    const led = readUsageLedger()
    const currentNow = now()
    const today = todayKey()
    const summary = daySummary(led, today, currentNow)
    const nowSec = Math.floor(currentNow / 1000)
    const hasKey = hasKeyOverride !== undefined ? Boolean(hasKeyOverride) : Boolean(visible.hasKey)
    return {
      ...visible,
      hasKey,
      isPeak: isPeakTime(nowSec),
      peakNextChangeAt: nextPeakChangeAt(nowSec),
      peakHolidays: HOLIDAY_VALLEY_LIST,
      todayUsage: summary.amount,
      todayUsageCurrency: summary.currency,
      usageSource: summary.source,
      usageLabel: summary.label,
      accounting: balanceSummary(led, today, currentNow),
      settings: readAlertSettingsFromLedger(led),
    }
  }

  function getBalance(options = {}) {
    const force = Boolean(options && options.force)
    const currentNow = now()
    if (!force && balanceCache && currentNow - balanceCache.at < BALANCE_TTL_MS) {
      return Promise.resolve(publicBalance(balanceCache.payload, balanceCache.hasKey))
    }
    if (balanceInFlight) return balanceInFlight
    balanceInFlight = fetchBalance()
      .then((payload) => {
        if (payload.ok) {
          let ledgerError = ''
          try {
            const sampleAt = Date.parse(payload.updatedAt)
            recordLedgerUsage(
              payload.totalBalance,
              payload.currency,
              payload.accountTag,
              Number.isFinite(sampleAt) ? sampleAt : now(),
            )
          } catch (err) {
            ledgerError = String((err && err.message) || err).slice(0, 160)
          }
          const visible = publicBalance(payload, payload.hasKey)
          balanceCache = { at: now(), payload, hasKey: Boolean(payload.hasKey) }
          return ledgerError ? { ...visible, ledgerError } : visible
        }
        if (payload.transient && balanceCache) {
          return { ...publicBalance(balanceCache.payload, payload.hasKey), stale: true, error: payload.error }
        }
        return publicBalance(payload, payload.hasKey)
      })
      .catch((err) => ({
        ok: false,
        code: 'ERROR',
        error: '余额服务异常: ' + String((err && err.message) || err).slice(0, 200),
      }))
      .finally(() => {
        balanceInFlight = null
      })
    return balanceInFlight
  }

  function appendUsageEvent(ev) {
    const led = readUsageLedger()
    led.events = Array.isArray(led.events) ? led.events : []
    const ts = Number(ev.ts) || now()
    led.events.push({
      ts,
      day: beijingDay(ts),
      model: String(ev.model || '未知'),
      cost: preciseMoney(Number(ev.cost) || 0),
      tokens: Math.round(Number(ev.tokens) || 0),
    })
    pruneLedgerUsage(led)
    writeUsageLedger(led)
  }

  function finalizeTurn(sessionId) {
    const agg = turnAggs.get(sessionId)
    if (agg && agg.cost > 0) {
      const byModel = agg.byModel || {}
      const byModelTokens = agg.byModelTokens || {}
      const modelNames = Object.keys(byModel)
      if (modelNames.length > 0) {
        for (const mname of modelNames) {
          appendUsageEvent({
            ts: agg.lastTs,
            model: mname,
            cost: byModel[mname],
            tokens: byModelTokens[mname] || 0,
          })
        }
      } else {
        appendUsageEvent({ ts: agg.lastTs, model: '未知', cost: agg.cost, tokens: agg.tokens })
      }
    }
    turnAggs.delete(sessionId)
  }

  function handleSessionEvent(sessionId, event) {
    try {
      if (!isActive()) return
      const type = event && event.type
      const d = event && event.data
      if (!d || typeof d !== 'object') return
      if (type === 'turn/end') {
        finalizeTurn(sessionId)
        return
      }
      if (type !== 'assistant/message') return
      const turn = Number(d.turn)
      const usage = d.usage
      if (!usage || typeof usage !== 'object' || !Number.isFinite(turn)) return
      let agg = turnAggs.get(sessionId)
      const tsNow = now()
      if (!agg || agg.turn !== turn) {
        if (agg) finalizeTurn(sessionId)
        pruneMapByTtl(turnAggs, TURN_AGG_TTL_MS, (v) => (v && v.lastTs) || 0, tsNow)
        agg = { turn, cost: 0, tokens: 0, byModel: {}, byModelTokens: {}, lastTs: tsNow }
        touchMapLru(turnAggs, sessionId, agg, MAX_TURN_AGGS)
      } else {
        agg.lastTs = tsNow
      }
      const input = Number(usage.inputTokens) || 0
      const cache = Number(usage.cacheReadTokens) || 0
      // DSH outputTokens already includes reasoningTokens; never add reasoningTokens separately.
      const outputBilled = Number(usage.outputTokens) || 0
      const toks = input + cache + outputBilled
      agg.tokens += toks
      const model = (d.message && d.message.source && d.message.source.model) || d.model || ''
      const p = priceFor(model)
      const off = isPeakTime(Math.floor(now() / 1000)) ? 1 : 0
      const costMsg = (cache / 1e6) * p.hit[off] + (input / 1e6) * p.miss[off] + (outputBilled / 1e6) * p.out[off]
      agg.cost = addMoney(agg.cost, costMsg)
      if (model) {
        agg.byModel[model] = addMoney(agg.byModel[model] || 0, costMsg)
        agg.byModelTokens[model] = (agg.byModelTokens[model] || 0) + toks
      }
      agg.lastTs = now()
    } catch (err) {
      log('balance-session-event-error', { message: String((err && err.message) || err).slice(0, 120) })
    }
  }

  function getRecords() {
    const led = readUsageLedger()
    const events = Array.isArray(led.events) ? led.events : []
    const currentNow = now()
    const today = todayKey()
    function modelsFor(day) {
      const map = new Map()
      for (const e of events) {
        if (!e || e.day !== day) continue
        const name = String(e.model || '未知')
        map.set(name, addMoney(map.get(name) || 0, Number(e.cost) || 0))
      }
      return Array.from(map, ([model, cost]) => ({ model, cost, source: 'events', currency: 'CNY' })).sort(
        (a, b) => b.cost - a.cost,
      )
    }
    function forDay(date) {
      const summary = daySummary(led, date, currentNow)
      const models = modelsFor(date)
      return {
        ...summary,
        date,
        total: summary.amount,
        models,
        modelTotal: sumMoney(models.map((m) => m.cost)),
        modelCurrency: 'CNY',
      }
    }
    const todayData = forDay(today)
    const days7 = Array.from({ length: 7 }, (_, i) => forDay(dayOffset(today, -i)))
    const total7ByCurrency = {}
    for (const d of days7) {
      total7ByCurrency[d.currency] = addMoney(total7ByCurrency[d.currency] || 0, d.total)
    }
    const days = new Set([today, ...Object.keys(led.history || {}), ...accountingDays(led)])
    for (const e of events) if (e && /^\d{4}-\d{2}-\d{2}$/.test(e.day)) days.add(e.day)
    return {
      ok: true,
      today: todayData,
      days7,
      total7: total7ByCurrency[todayData.currency] || 0,
      total7Currency: todayData.currency,
      total7ByCurrency,
      all: {
        days: Array.from(days)
          .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
          .sort()
          .reverse()
          .map(forDay),
        events: events
          .slice()
          .sort((a, b) => (Number(b && b.ts) || 0) - (Number(a && a.ts) || 0))
          .slice(0, 500),
      },
      settings: readAlertSettingsFromLedger(led),
    }
  }

  async function getAdjustments() {
    const fresh = await getBalance({ force: true })
    const led = readUsageLedger()
    const currentNow = now()
    const days = accountingDays(led)
      .sort()
      .reverse()
      .map((day) => balanceSummary(led, day, currentNow))
      .filter(Boolean)
    return {
      ok: true,
      days,
      today: todayKey(),
      fresh: Boolean(fresh && fresh.ok && !fresh.stale),
      error: !fresh || !fresh.ok || fresh.stale ? (fresh && fresh.error) || '余额暂未刷新' : null,
    }
  }

  async function saveAdjustment(input) {
    if (!input || typeof input !== 'object') return { ok: false, error: '校正内容无效' }
    const today = todayKey()
    if (input.day === today) {
      const fresh = await getBalance({ force: true })
      if (!fresh || !fresh.ok || fresh.stale) {
        return { ok: false, error: '暂时无法刷新余额，请稍后再保存校正' }
      }
    }
    const led = readUsageLedger()
    let summary
    try {
      summary = reconcileBalance(led, input, now())
    } catch (err) {
      return { ok: false, status: (err && err.status) || 400, error: String((err && err.message) || err) }
    }
    if (!writeUsageLedger(led)) return { ok: false, error: '校正保存失败，请检查数据目录写入权限' }
    balanceCache = null
    return { ok: true, summary }
  }

  async function saveKey(input = {}) {
    const credSvc = getHostService('credentials')
    if (!credSvc) return { ok: false, error: '宿主凭据服务不可用' }
    if (input.remove === true) {
      try {
        if (typeof credSvc.unset === 'function') await credSvc.unset(API_KEY_REF)
        else if (typeof credSvc.deleteRecord === 'function') await credSvc.deleteRecord(API_KEY_REF)
        else return { ok: false, error: '凭据服务不支持删除密钥' }
        balanceCache = null
        return { ok: true, configured: false }
      } catch (err) {
        return { ok: false, error: '删除密钥失败: ' + String((err && err.message) || err).slice(0, 160) }
      }
    }
    const value = String(input.keyValue || '').trim()
    if (!value) return { ok: false, error: '请输入有效的 DeepSeek API Key' }
    if (typeof credSvc.set !== 'function') return { ok: false, error: '凭据服务不支持写入密钥' }
    try {
      await credSvc.set(API_KEY_REF, value)
      balanceCache = null
      return { ok: true, configured: true }
    } catch (err) {
      return { ok: false, error: '保存密钥失败: ' + String((err && err.message) || err).slice(0, 160) }
    }
  }

  function start() {
    if (started) return
    started = true
    try {
      const disposeEvent = onHostEvent('session/event', (session, event) => {
        const sid = (typeof session === 'string' ? session : session && (session.id || session.sessionId)) || 'default'
        handleSessionEvent(sid, event)
      })
      if (typeof disposeEvent === 'function') disposers.push(disposeEvent)
    } catch (err) {
      log('balance-subscribe-event-error', { message: String((err && err.message) || err).slice(0, 120) })
    }
    try {
      const disposeDisposed = onHostEvent('session/disposed', (session) => {
        const sid = typeof session === 'string' ? session : session && (session.id || session.sessionId)
        if (sid) turnAggs.delete(sid)
      })
      if (typeof disposeDisposed === 'function') disposers.push(disposeDisposed)
    } catch {
      /* Optional disposal hook. */
    }
  }

  function dispose() {
    started = false
    while (disposers.length > 0) {
      const d = disposers.pop()
      try {
        d()
      } catch {
        /* Best effort. */
      }
    }
    turnAggs.clear()
  }

  return {
    start,
    dispose,
    getBalance,
    getRecords,
    getSettings,
    saveSettings,
    getAdjustments,
    saveAdjustment,
    saveKey,
  }
}

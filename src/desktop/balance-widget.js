// Top-right balance capsule, left-click status popover (real-time refresh +
// today's consumption + peak/valley countdown), right-click accounting & options
// panel, and lightweight alert/budget reminder bubbles.
import {
  DEFAULT_TOP_UP_URL,
  beijingTodayKey,
  computePeakInfo,
  evaluateReminders,
  formatBeijingDateTime,
  formatCountdown,
  formatDayLabel,
  formatMoney,
  usageModelLabel,
} from './balance-helpers.js'
import { usePresence, usePresenceQueue } from '../ui/presence.js'
import { createBalanceModals } from './balance-modals.js'

const POLL_INTERVAL_MS = 60000

function balanceIcon(h, kind, spinning = false) {
  const props = {
    className: 'fm-balance-icon-svg' + (spinning ? ' is-spinning' : ''),
    viewBox: '0 0 24 24',
    width: '13',
    height: '13',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '1.9',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  }
  if (kind === 'topup') {
    return h(
      'svg',
      props,
      h('rect', { x: '2', y: '5', width: '20', height: '14', rx: '2' }),
      h('line', { x1: '2', y1: '10', x2: '22', y2: '10' }),
      h('line', { x1: '6', y1: '15', x2: '10', y2: '15' }),
    )
  }
  return h('svg', props, h('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }), h('polyline', { points: '21 3 21 9 15 9' }))
}

export function createBalanceWidget(deps) {
  const h = deps.h
  const React = deps.React
  const rpc = deps.rpc
  const createPortal = typeof deps.createPortal === 'function' ? deps.createPortal : null
  const closeDesktopMenu = typeof deps.closeDesktopMenu === 'function' ? deps.closeDesktopMenu : null
  const onNotify = typeof deps.onNotify === 'function' ? deps.onNotify : null
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const modals = createBalanceModals({ h, React, rpc })

  function BalanceWidget(props) {
    const enabled = Boolean(props && props.enabled)
    const active = props && props.active !== undefined ? Boolean(props.active) : true
    const [balance, setBalance] = React.useState(null)
    const [records, setRecords] = React.useState(null)
    const [loadingBalance, setLoadingBalance] = React.useState(false)
    const [loadingRecords, setLoadingRecords] = React.useState(false)
    const [mode, setMode] = React.useState(null) // null | 'status' | 'menu'
    const popItems = usePresenceQueue(React, mode || '', mode, 135)
    const [modal, setModal] = React.useState(null) // null | { kind: 'more' | 'reconcile' | 'alert' | 'budget' | 'key' }
    const modalPres = usePresence(React, Boolean(modal), 140, modal)
    const [bubbles, setBubbles] = React.useState([])
    const [nowMs, setNowMs] = React.useState(() => now())

    const wrapRef = React.useRef(null)
    const firedRef = React.useRef({ alertKey: null, budgetKey: null })
    const bubbleTimersRef = React.useRef({})
    const bubbleSeqRef = React.useRef(0)
    const mountedRef = React.useRef(true)
    const inflightRef = React.useRef(null)
    const lastFetchedAtRef = React.useRef(0)

    function dismissBubble(id) {
      const timers = bubbleTimersRef.current
      if (timers[id]) {
        clearTimeout(timers[id])
        delete timers[id]
      }
      setBubbles((prev) => prev.filter((item) => item.id !== id))
    }

    function pushBubble(item) {
      if (!item) return
      if (onNotify) {
        const autoClose = Boolean(item.autoClose) && Number(item.ttlSec) > 0
        const topUpUrl = typeof item.topUpUrl === 'string' ? item.topUpUrl.trim() : ''
        onNotify({
          idPrefix: 'bal',
          kind: item.kind === 'budget' ? 'balanceBudget' : 'balanceAlert',
          replaceKey: 'balance:' + String(item.kind || 'alert'),
          label: item.title || (item.kind === 'budget' ? '今日预算提醒' : '余额预警'),
          detailText: String(item.text || ''),
          status: item.kind === 'alert' ? 'error' : 'blocked',
          autoDismissMs: autoClose ? Math.round(Number(item.ttlSec) * 1000) : 0,
          persistent: !autoClose,
          actionHref: topUpUrl,
          actionLabel: topUpUrl ? '去充值 ↗' : '',
        })
        return
      }
      const id = 'bal-bub-' + (bubbleSeqRef.current += 1)
      const entry = Object.assign({ id }, item)
      setBubbles((prev) => prev.filter((b) => b.kind !== entry.kind).concat([entry]))
      if (entry.autoClose && Number(entry.ttlSec) > 0) {
        const timer = setTimeout(
          () => {
            dismissBubble(id)
          },
          Number(entry.ttlSec) * 1000,
        )
        if (typeof timer.unref === 'function') timer.unref()
        bubbleTimersRef.current[id] = timer
      }
    }

    function processBalanceResult(res) {
      if (!mountedRef.current || !res || typeof res !== 'object') return
      setBalance((prev) => {
        if (res.ok) return res
        if (prev && prev.ok) {
          return Object.assign({}, prev, {
            error: res.error || '余额刷新失败',
            stale: true,
            hasKey: res.hasKey !== undefined ? res.hasKey : prev.hasKey,
            isPeak: res.isPeak !== undefined ? res.isPeak : prev.isPeak,
            peakNextChangeAt: res.peakNextChangeAt !== undefined ? res.peakNextChangeAt : prev.peakNextChangeAt,
            peakHolidays: res.peakHolidays || prev.peakHolidays,
            todayUsage: res.todayUsage !== undefined ? res.todayUsage : prev.todayUsage,
            todayUsageCurrency: res.todayUsageCurrency || prev.todayUsageCurrency,
            usageLabel: res.usageLabel || prev.usageLabel,
            accounting: res.accounting || prev.accounting,
            settings: res.settings || prev.settings,
          })
        }
        return res
      })
      if (res.settings) {
        const evalRes = evaluateReminders({
          balance: res.ok ? res.totalBalance : null,
          todayUsage: res.todayUsage,
          today: beijingTodayKey(),
          settings: res.settings,
          firedState: firedRef.current,
        })
        firedRef.current = evalRes.nextFiredState
        for (const trig of evalRes.triggers) pushBubble(trig)
      }
    }

    function refreshBalance(force = false) {
      if (!enabled || typeof rpc !== 'function') return Promise.resolve(null)
      if (inflightRef.current && !force) return inflightRef.current
      setLoadingBalance(true)
      const req = rpc('balanceGet', { force: Boolean(force) })
        .then((res) => {
          lastFetchedAtRef.current = now()
          processBalanceResult(res)
          if (mountedRef.current) setLoadingBalance(false)
          return res
        })
        .catch((err) => {
          lastFetchedAtRef.current = now()
          if (mountedRef.current) {
            setBalance((prev) =>
              Object.assign({}, prev || {}, {
                ok: prev ? prev.ok : false,
                error: String((err && err.message) || err || '余额查询失败'),
                stale: Boolean(prev && prev.ok),
              }),
            )
            setLoadingBalance(false)
          }
          return null
        })
        .finally(() => {
          if (inflightRef.current === req) inflightRef.current = null
        })
      inflightRef.current = req
      return req
    }

    function fetchRecords() {
      if (!enabled || typeof rpc !== 'function') return Promise.resolve(null)
      setLoadingRecords(true)
      return rpc('balanceRecords')
        .then((res) => {
          if (mountedRef.current && res && res.ok) setRecords(res)
          if (mountedRef.current) setLoadingRecords(false)
          return res
        })
        .catch(() => {
          if (mountedRef.current) setLoadingRecords(false)
          return null
        })
    }

    React.useEffect(() => {
      mountedRef.current = true
      if (!enabled) {
        setMode(null)
        setModal(null)
        return undefined
      }
      if (!active) {
        return undefined
      }
      let cancelled = false
      let timer = 0
      const scheduleNext = (delayMs) => {
        if (cancelled) return
        if (timer) clearTimeout(timer)
        timer = setTimeout(
          () => {
            timer = 0
            if (cancelled) return
            refreshBalance(false).finally(() => {
              if (!cancelled) scheduleNext(POLL_INTERVAL_MS)
            })
          },
          Math.max(0, delayMs),
        )
        if (timer && typeof timer.unref === 'function') timer.unref()
      }
      const elapsed = lastFetchedAtRef.current > 0 ? now() - lastFetchedAtRef.current : POLL_INTERVAL_MS
      if (elapsed >= POLL_INTERVAL_MS) {
        refreshBalance(false).finally(() => {
          if (!cancelled) scheduleNext(POLL_INTERVAL_MS)
        })
      } else {
        scheduleNext(POLL_INTERVAL_MS - elapsed)
      }
      return () => {
        cancelled = true
        mountedRef.current = false
        if (timer) clearTimeout(timer)
        for (const id of Object.keys(bubbleTimersRef.current)) {
          clearTimeout(bubbleTimersRef.current[id])
          delete bubbleTimersRef.current[id]
        }
      }
    }, [enabled, active])

    React.useEffect(() => {
      if (!enabled || mode !== 'status') return undefined
      setNowMs(Date.now())
      const ticker = setInterval(() => {
        setNowMs(Date.now())
      }, 1000)
      if (typeof ticker.unref === 'function') ticker.unref()
      return () => clearInterval(ticker)
    }, [enabled, mode])

    React.useEffect(() => {
      if ((!mode && !modal) || typeof document === 'undefined') return undefined
      const onDown = (event) => {
        if (!mode) return
        if (wrapRef.current && wrapRef.current.contains(event.target)) return
        if (
          event.target &&
          typeof event.target.closest === 'function' &&
          event.target.closest('.fm-balance-modal-backdrop')
        ) {
          return
        }
        setMode(null)
      }
      const onKey = (event) => {
        if (event.key !== 'Escape') return
        if (modal) {
          event.stopPropagation()
          setModal(null)
        } else if (mode) {
          event.stopPropagation()
          setMode(null)
        }
      }
      document.addEventListener('pointerdown', onDown, true)
      document.addEventListener('keydown', onKey, true)
      return () => {
        document.removeEventListener('pointerdown', onDown, true)
        document.removeEventListener('keydown', onKey, true)
      }
    }, [mode, modal])

    if (!enabled) return null

    const hasBalance = Boolean(balance && balance.ok)
    const currency = (balance && balance.currency) || 'CNY'
    const needsReview = Boolean(balance && balance.accounting && balance.accounting.needsReview)
    const isStale = Boolean(balance && balance.stale)
    const hasError = Boolean(balance && balance.error && !hasBalance)

    const capsuleLabel = hasBalance ? formatMoney(balance.totalBalance, currency) : loadingBalance ? '¥ …' : '余额 —'
    const capsuleTitle = hasError
      ? balance.error + '\n左键刷新并查看详情 · 右键打开记账与设置'
      : (isStale ? '暂使用缓存余额（' + balance.error + '）\n' : '') +
        '左键：实时刷新并查看今日消费与峰谷时段\n右键：打开记账与选项菜单'

    function onLeftClick(event) {
      event.stopPropagation()
      if (closeDesktopMenu) closeDesktopMenu()
      const nextMode = mode === 'status' ? null : 'status'
      setMode(nextMode)
      if (nextMode === 'status') {
        setNowMs(Date.now())
        refreshBalance(true)
      }
    }

    function onRightClick(event) {
      event.preventDefault()
      event.stopPropagation()
      if (closeDesktopMenu) closeDesktopMenu()
      const nextMode = mode === 'menu' ? null : 'menu'
      setMode(nextMode)
      if (nextMode === 'menu') {
        fetchRecords()
        if (!balance) refreshBalance(false)
      }
    }

    function openModal(kind) {
      setMode(null)
      setModal({ kind })
    }

    const peakInfo = computePeakInfo(nowMs, balance && balance.peakHolidays)
    const settings = (records && records.settings) || (balance && balance.settings) || {}
    const alertCfg = settings.alert || {}
    const budgetCfg = settings.budget || {}
    const accounting = (balance && balance.accounting) || null
    const todayUsageAmount =
      balance && balance.todayUsage !== undefined ? balance.todayUsage : records && records.today && records.today.total
    const todayUsageCur =
      (balance && balance.todayUsageCurrency) || (records && records.today && records.today.currency) || currency
    const todayModels = (records && records.today && records.today.models) || []
    const days7 = (records && records.days7) || []
    const todayKey = beijingTodayKey(nowMs)

    function renderStatusPopover(closing, key) {
      const updatedText = balance && balance.updatedAt ? formatBeijingDateTime(Date.parse(balance.updatedAt)) : '—'
      const topUpHref =
        (alertCfg && typeof alertCfg.topUpUrl === 'string' && alertCfg.topUpUrl.trim()) || DEFAULT_TOP_UP_URL
      const hasSplit =
        hasBalance &&
        ((balance.rechargeBalance !== null && balance.rechargeBalance !== undefined) ||
          (balance.bonusBalance !== null && balance.bonusBalance !== undefined))

      return h(
        'div',
        {
          key,
          className: 'fm-balance-popover fm-balance-status-pop' + (closing ? ' is-closing' : ''),
          'data-fm-balance-popover': 'status',
          onClick: (event) => event.stopPropagation(),
          onContextMenu: (event) => {
            event.preventDefault()
            event.stopPropagation()
          },
        },
        h(
          'div',
          { className: 'fm-balance-pop-head' },
          h('strong', null, 'DeepSeek 余额'),
          h(
            'a',
            {
              className: 'fm-balance-mini-btn fm-balance-icon-btn',
              href: topUpHref,
              target: '_blank',
              rel: 'noreferrer noopener',
              title: '去充值',
              'aria-label': '去充值',
            },
            balanceIcon(h, 'topup'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-balance-mini-btn fm-balance-icon-btn',
              disabled: loadingBalance,
              title: loadingBalance ? '刷新中…' : '刷新余额',
              'aria-label': loadingBalance ? '刷新中…' : '刷新余额',
              onClick: () => refreshBalance(true),
            },
            balanceIcon(h, 'refresh', loadingBalance),
          ),
        ),
        h(
          'div',
          { className: 'fm-balance-hero' },
          h(
            'div',
            { className: 'fm-balance-hero-amt fm-balance-num' },
            hasBalance ? formatMoney(balance.totalBalance, currency) : '—',
          ),
          hasSplit
            ? h(
                'div',
                { className: 'fm-balance-muted' },
                '充值 ' +
                  formatMoney(balance.rechargeBalance, currency) +
                  ' · 赠金 ' +
                  formatMoney(balance.bonusBalance, currency),
              )
            : null,
          h('div', { className: 'fm-balance-muted' }, '更新于 ' + updatedText),
        ),
        h('div', { className: 'fm-balance-divider' }),
        h(
          'div',
          { className: 'fm-balance-kv' },
          h('span', { className: 'fm-balance-muted' }, '今日消费'),
          h(
            'div',
            { className: 'fm-balance-kv-right' },
            h('span', { className: 'fm-balance-num fm-balance-strong' }, formatMoney(todayUsageAmount, todayUsageCur)),
            needsReview
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-balance-warn-pill',
                    onClick: () => openModal('reconcile'),
                  },
                  '待核对',
                )
              : null,
          ),
        ),
        balance && balance.usageLabel
          ? h(
              'div',
              { className: 'fm-balance-muted', style: { textAlign: 'right', marginTop: '-2px' } },
              balance.usageLabel,
            )
          : null,
        h('div', { className: 'fm-balance-divider' }),
        h(
          'div',
          { className: 'fm-balance-peak-box' },
          h(
            'div',
            { className: 'fm-balance-kv' },
            h(
              'span',
              { className: 'fm-balance-peak-pill ' + (peakInfo.isPeak ? 'is-peak' : 'is-valley') },
              (peakInfo.isPeak ? '🔴 ' : '🟢 ') + peakInfo.label,
            ),
            h(
              'span',
              { className: 'fm-balance-num fm-balance-countdown' },
              peakInfo.changePrefix + formatCountdown(peakInfo.nextChangeAt, nowMs),
            ),
          ),
        ),
        balance && balance.error
          ? h('div', { className: 'fm-balance-error', style: { marginTop: '6px' } }, balance.error)
          : null,
      )
    }

    function renderMenuPopover(closing, key) {
      const alertSummary = alertCfg.on ? '余额 ≤ ' + (alertCfg.below ?? 5) : '已关闭'
      const budgetSummary = budgetCfg.on ? '消费 ≥ ' + (budgetCfg.amount ?? 10) : '已关闭'
      const reconcileSummary = needsReview ? '待核对余额调整' : (accounting && accounting.label) || '核对充值/扣减'
      const keySummary = balance && balance.hasKey ? '已配置' : '回退账号登录'

      return h(
        'div',
        {
          key,
          className: 'fm-balance-popover fm-balance-menu-pop' + (closing ? ' is-closing' : ''),
          'data-fm-balance-popover': 'menu',
          onClick: (event) => event.stopPropagation(),
          onContextMenu: (event) => {
            event.preventDefault()
            event.stopPropagation()
          },
        },
        h(
          'div',
          { className: 'fm-balance-pop-head' },
          h('strong', null, '记账与选项'),
          h('span', { className: 'fm-balance-muted' }, hasBalance ? formatMoney(balance.totalBalance, currency) : '—'),
        ),
        h(
          'div',
          { className: 'fm-balance-opt-list' },
          h(
            'div',
            { className: 'fm-balance-opt-row' },
            h('span', { className: 'fm-balance-opt-name' }, '余额预警'),
            h('span', { className: 'fm-balance-opt-val' }, alertSummary),
            h(
              'button',
              { type: 'button', className: 'fm-balance-mini-btn', onClick: () => openModal('alert') },
              '设置',
            ),
          ),
          h(
            'div',
            { className: 'fm-balance-opt-row' },
            h('span', { className: 'fm-balance-opt-name' }, '今日预算'),
            h('span', { className: 'fm-balance-opt-val' }, budgetSummary),
            h(
              'button',
              { type: 'button', className: 'fm-balance-mini-btn', onClick: () => openModal('budget') },
              '设置',
            ),
          ),
          h(
            'div',
            { className: 'fm-balance-opt-row' },
            h('span', { className: 'fm-balance-opt-name' }, '余额校正'),
            h('span', { className: 'fm-balance-opt-val' + (needsReview ? ' is-warn' : '') }, reconcileSummary),
            h(
              'button',
              { type: 'button', className: 'fm-balance-mini-btn', onClick: () => openModal('reconcile') },
              '校正',
            ),
          ),
          h(
            'div',
            { className: 'fm-balance-opt-row' },
            h('span', { className: 'fm-balance-opt-name' }, 'API Key'),
            h('span', { className: 'fm-balance-opt-val' }, keySummary),
            h('button', { type: 'button', className: 'fm-balance-mini-btn', onClick: () => openModal('key') }, '配置'),
          ),
        ),
        h('div', { className: 'fm-balance-divider' }),
        h(
          'div',
          { className: 'fm-balance-rec-sec' },
          h(
            'div',
            { className: 'fm-balance-sec-head' },
            h('span', null, '本机模型费用'),
            h(
              'span',
              { className: 'fm-balance-num' },
              formatMoney(records && records.today ? records.today.modelTotal : 0, 'CNY'),
            ),
          ),
          loadingRecords && !records
            ? h('div', { className: 'fm-balance-muted' }, '加载中…')
            : todayModels.length === 0
              ? h('div', { className: 'fm-balance-muted' }, '今日暂无本机会话费用明细')
              : h(
                  'div',
                  { className: 'fm-balance-rec-list' },
                  todayModels.map((row) =>
                    h(
                      'div',
                      { key: row.model, className: 'fm-balance-rec-row' },
                      h('span', { className: 'fm-balance-rec-name', title: row.model }, usageModelLabel(row.model)),
                      h('span', { className: 'fm-balance-num' }, formatMoney(row.cost, 'CNY')),
                    ),
                  ),
                ),
        ),
        h('div', { className: 'fm-balance-divider' }),
        h(
          'div',
          { className: 'fm-balance-rec-sec' },
          h(
            'div',
            { className: 'fm-balance-sec-head' },
            h('span', null, '近 7 天使用记录'),
            h(
              'span',
              { className: 'fm-balance-num' },
              formatMoney(records ? records.total7 : 0, (records && records.total7Currency) || 'CNY'),
            ),
          ),
          h(
            'div',
            { className: 'fm-balance-rec-list' },
            days7.length === 0
              ? h('div', { className: 'fm-balance-muted' }, loadingRecords ? '加载中…' : '暂无记录')
              : days7.map((row) =>
                  h(
                    'div',
                    { key: row.date, className: 'fm-balance-rec-row', title: row.label || '' },
                    h('span', { className: 'fm-balance-rec-name' }, formatDayLabel(row.date, todayKey)),
                    h('span', { className: 'fm-balance-num' }, formatMoney(row.total, row.currency)),
                  ),
                ),
          ),
        ),
        h(
          'div',
          { className: 'fm-balance-pop-foot' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-balance-mini-btn fm-balance-grow',
              onClick: () => openModal('more'),
            },
            '更多消费记录…',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-balance-mini-btn fm-balance-icon-btn',
              disabled: loadingRecords || loadingBalance,
              title: loadingRecords || loadingBalance ? '刷新中…' : '刷新余额与记录',
              'aria-label': loadingRecords || loadingBalance ? '刷新中…' : '刷新余额与记录',
              onClick: () => {
                refreshBalance(true)
                fetchRecords()
              },
            },
            balanceIcon(h, 'refresh', loadingRecords || loadingBalance),
          ),
        ),
      )
    }

    function renderBubbles() {
      if (bubbles.length === 0) return null
      return h(
        'div',
        {
          className: 'fm-balance-bubbles',
          'data-fm-balance-bubbles': '1',
          onClick: (event) => event.stopPropagation(),
        },
        bubbles.map((b) =>
          h(
            'div',
            { key: b.id, className: 'fm-balance-bubble fm-balance-bubble-' + (b.kind || 'alert') },
            h(
              'div',
              { className: 'fm-balance-bubble-head' },
              h('strong', null, b.title),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-toast-close',
                  onClick: () => dismissBubble(b.id),
                },
                '✕',
              ),
            ),
            h('div', { className: 'fm-balance-bubble-text' }, b.text),
            b.topUpUrl
              ? h(
                  'a',
                  {
                    className: 'fm-balance-mini-btn fm-balance-icon-btn',
                    style: { alignSelf: 'flex-start' },
                    href: b.topUpUrl,
                    target: '_blank',
                    rel: 'noreferrer noopener',
                    title: '去充值',
                    'aria-label': '去充值',
                  },
                  balanceIcon(h, 'topup'),
                )
              : null,
          ),
        ),
      )
    }

    function renderActiveModal() {
      const activeModal = modalPres.mounted ? modalPres.value : null
      if (!activeModal) return null
      const closing = modalPres.closing
      let node = null
      if (activeModal.kind === 'more') {
        node = h(modals.MoreRecordsModal, {
          initialRecords: records,
          closing,
          onClose: () => setModal(null),
        })
      } else if (activeModal.kind === 'reconcile') {
        node = h(modals.ReconcileModal, {
          closing,
          onClose: () => setModal(null),
          onSaved: () => {
            refreshBalance(true)
            fetchRecords()
          },
        })
      } else if (activeModal.kind === 'alert' || activeModal.kind === 'budget') {
        node = h(modals.ReminderSettingsModal, {
          kind: activeModal.kind,
          settings,
          closing,
          onClose: () => setModal(null),
          onTestBubble: (preview) => pushBubble(preview),
          onSaved: (nextSettings) => {
            setBalance((prev) => (prev ? Object.assign({}, prev, { settings: nextSettings }) : prev))
            setRecords((prev) => (prev ? Object.assign({}, prev, { settings: nextSettings }) : prev))
            refreshBalance(false)
          },
        })
      } else if (activeModal.kind === 'key') {
        node = h(modals.ApiKeyModal, {
          hasKey: Boolean(balance && balance.hasKey),
          closing,
          onClose: () => setModal(null),
          onSaved: () => {
            refreshBalance(true)
            fetchRecords()
          },
        })
      }
      if (!node) return null
      if (createPortal && typeof document !== 'undefined' && typeof document.querySelector === 'function') {
        const rootEl = document.querySelector('.fm-root')
        if (rootEl) return createPortal(node, rootEl)
      }
      return node
    }

    return h(
      'div',
      { ref: wrapRef, className: 'fm-balance-wrap' },
      h(
        'button',
        {
          type: 'button',
          className:
            'fm-bar-btn fm-balance-btn' +
            (mode ? ' fm-on' : '') +
            (needsReview || isStale ? ' is-warn' : '') +
            (hasError ? ' is-error' : ''),
          'data-fm-balance-entry': '1',
          title: capsuleTitle,
          onClick: onLeftClick,
          onContextMenu: onRightClick,
        },
        h('span', { className: 'fm-balance-num' }, capsuleLabel),
        needsReview || isStale
          ? h('span', { className: 'fm-balance-dot fm-balance-dot-warn' })
          : hasError
            ? h('span', { className: 'fm-balance-dot fm-balance-dot-err' })
            : null,
      ),
      popItems.length > 0
        ? popItems.map((entry) =>
            entry.value === 'status'
              ? renderStatusPopover(entry.closing, entry.instanceKey)
              : entry.value === 'menu'
                ? renderMenuPopover(entry.closing, entry.instanceKey)
                : null,
          )
        : null,
      renderBubbles(),
      renderActiveModal(),
    )
  }

  return { BalanceWidget }
}

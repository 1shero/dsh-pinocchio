// Modal dialogs for the top-bar balance widget:
// - MoreRecordsModal (historical summary, 30-day SVG chart, model ratios, search)
// - ReconcileModal (balance credit/debit reconciliation)
// - ReminderSettingsModal (alert / daily budget threshold & bubble template)
// - ApiKeyModal (DEEPSEEK_API_KEY credential management)
import {
  DEFAULT_ALERT_MSG,
  DEFAULT_BUDGET_MSG,
  DEFAULT_TOP_UP_URL,
  aggregateModels,
  beijingTodayKey,
  filterUsageRecords,
  formatBeijingDateTime,
  formatEventTime,
  formatMoney,
  renderReminderText,
  usageModelLabel,
} from './balance-helpers.js'

const RATIO_COLORS = Object.freeze(['#58a6ff', '#30d158', '#ffd479', '#ff9f9a', '#bf5af2', '#64d2ff'])

export function createBalanceModals(deps) {
  const h = deps.h
  const React = deps.React
  const rpc = deps.rpc

  function useModalEscape(onDismiss) {
    const dismissRef = React && typeof React.useRef === 'function' ? React.useRef(onDismiss) : { current: onDismiss }
    dismissRef.current = onDismiss
    if (React && typeof React.useEffect === 'function') {
      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onKeyDown = (event) => {
          if (!event || event.key !== 'Escape') return
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          if (typeof dismissRef.current === 'function') dismissRef.current()
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [])
    }
  }

  function MoreRecordsModal(props) {
    useModalEscape(() => {
      if (props.onClose) props.onClose()
    })
    const [records, setRecords] = React.useState(props.initialRecords || null)
    const [loading, setLoading] = React.useState(!props.initialRecords)
    const [error, setError] = React.useState('')
    const [chartsOpen, setChartsOpen] = React.useState(false)
    const [detailsOpen, setDetailsOpen] = React.useState(false)
    const [query, setQuery] = React.useState('')
    const [expandedDays, setExpandedDays] = React.useState({})
    const [limitDays, setLimitDays] = React.useState(14)
    const [hoverBar, setHoverBar] = React.useState(null)
    const [highlightDay, setHighlightDay] = React.useState('')

    React.useEffect(() => {
      let alive = true
      setLoading(true)
      rpc('balanceRecords')
        .then((res) => {
          if (!alive) return
          if (res && res.ok) {
            setRecords(res)
            setError('')
          } else {
            setError((res && res.error) || '加载消费记录失败')
          }
          setLoading(false)
        })
        .catch((err) => {
          if (!alive) return
          setError(String((err && err.message) || err || '加载消费记录失败'))
          setLoading(false)
        })
      return () => {
        alive = false
      }
    }, [])

    const allDays = ((records && records.all && records.all.days) || [])
      .slice()
      .sort((a, b) => (String(a.date) < String(b.date) ? -1 : String(a.date) > String(b.date) ? 1 : 0))
    const allEvents = (records && records.all && records.all.events) || []
    const chartCurrency = (records && records.today && records.today.currency) || 'CNY'

    const sumAllByCurrency = {}
    let maxDay = null
    for (const dayRow of allDays) {
      const cur = dayRow.currency || 'CNY'
      sumAllByCurrency[cur] = (sumAllByCurrency[cur] || 0) + (Number(dayRow.total) || 0)
      if (cur === chartCurrency && (!maxDay || Number(dayRow.total) > Number(maxDay.total))) maxDay = dayRow
    }
    const overviewTotalText =
      Object.keys(sumAllByCurrency)
        .map((cur) => formatMoney(sumAllByCurrency[cur], cur))
        .join(' + ') || formatMoney(0, chartCurrency)

    const todayKey = beijingTodayKey()
    const chartDays = allDays.filter((row) => (row.currency || 'CNY') === chartCurrency).slice(-30)
    const todayAgg = aggregateModels(records && records.today ? [records.today] : [])
    const sevenAgg = aggregateModels((records && records.days7) || [])
    const sevenModelTotal = ((records && records.days7) || []).reduce(
      (sum, row) => sum + (Number(row && row.modelTotal) || 0),
      0,
    )

    const filtered = filterUsageRecords(allDays, allEvents, query)
    const visibleGroups = filtered.groups.slice(0, limitDays)

    function toggleDay(day) {
      setExpandedDays((prev) => Object.assign({}, prev, { [day]: !prev[day] }))
    }

    function pickChartDay(date) {
      setDetailsOpen(true)
      setExpandedDays((prev) => Object.assign({}, prev, { [date]: true }))
      setHighlightDay(date)
    }

    function renderRatioSection(title, agg, totalVal) {
      const sum = agg.reduce((acc, row) => acc + row.cost, 0) || 1
      return h(
        'div',
        { className: 'fm-balance-sec' },
        h(
          'div',
          { className: 'fm-balance-sec-head' },
          h('span', null, title),
          h('span', { className: 'fm-balance-num' }, formatMoney(totalVal, 'CNY')),
        ),
        agg.length === 0
          ? h('div', { className: 'fm-balance-muted' }, '暂无模型明细')
          : agg.map((row, idx) => {
              const pct = Math.round((row.cost / sum) * 100)
              return h(
                'div',
                { key: row.model, className: 'fm-balance-ratio-row' },
                h('span', { className: 'fm-balance-ratio-label', title: row.model }, usageModelLabel(row.model)),
                h(
                  'div',
                  { className: 'fm-balance-ratio-track' },
                  h('div', {
                    className: 'fm-balance-ratio-fill',
                    style: { width: pct + '%', background: RATIO_COLORS[idx % RATIO_COLORS.length] },
                  }),
                ),
                h('span', { className: 'fm-balance-ratio-pct' }, pct + '%'),
                h('span', { className: 'fm-balance-ratio-cost fm-balance-num' }, formatMoney(row.cost, 'CNY')),
              )
            }),
      )
    }

    function renderBarChart() {
      if (chartDays.length === 0) return h('div', { className: 'fm-balance-muted' }, '暂无每日数据')
      const width = 520
      const height = 148
      const padL = 48
      const padR = 10
      const padT = 12
      const padB = 22
      const iw = width - padL - padR
      const ih = height - padT - padB
      let max = 1
      for (const d of chartDays) max = Math.max(max, Number(d.total) || 0)
      const step = iw / chartDays.length
      const bw = Math.max(4, Math.min(26, step * 0.64))

      return h(
        'div',
        { className: 'fm-balance-chart-wrap' },
        h(
          'div',
          { className: 'fm-balance-sec-head' },
          h('span', null, '近30天消费 · ' + chartCurrency + '（点柱查看当日）'),
          hoverBar
            ? h(
                'span',
                { className: 'fm-balance-chart-tip fm-balance-num' },
                hoverBar.date + ' · ' + formatMoney(hoverBar.total, hoverBar.currency || chartCurrency),
              )
            : null,
        ),
        h(
          'svg',
          {
            className: 'fm-balance-chart-svg',
            viewBox: '0 0 ' + width + ' ' + height,
            onMouseLeave: () => setHoverBar(null),
          },
          h(
            'text',
            { x: padL - 6, y: padT + 8, className: 'fm-balance-axis-text', textAnchor: 'end' },
            formatMoney(max, chartCurrency),
          ),
          h(
            'text',
            { x: padL - 6, y: padT + ih / 2 + 3, className: 'fm-balance-axis-text', textAnchor: 'end' },
            formatMoney(max / 2, chartCurrency),
          ),
          h('text', { x: padL - 6, y: padT + ih + 3, className: 'fm-balance-axis-text', textAnchor: 'end' }, '0'),
          h('line', {
            x1: padL,
            y1: padT + ih,
            x2: width - padR,
            y2: padT + ih,
            className: 'fm-balance-chart-axis',
            strokeWidth: '1',
          }),
          chartDays.map((dayRow, idx) => {
            const val = Number(dayRow.total) || 0
            const barH = val > 0 ? Math.max(3, (val / max) * ih) : 2
            const x = padL + step * idx + (step - bw) / 2
            const y = padT + ih - barH
            const isHovered = hoverBar && hoverBar.date === dayRow.date
            const isToday = dayRow.date === todayKey
            const isZero = !isHovered && val <= 0
            const fill = isHovered ? '#ff6961' : isZero ? undefined : isToday ? '#30d158' : '#007aff'
            const showLabel = chartDays.length <= 15 || idx % Math.ceil(chartDays.length / 12) === 0
            return h(
              'g',
              {
                key: dayRow.date,
                style: { cursor: 'pointer' },
                onMouseEnter: () => setHoverBar(dayRow),
                onClick: () => pickChartDay(dayRow.date),
              },
              h('rect', {
                x,
                y,
                width: bw,
                height: barH,
                rx: 2,
                className: isZero ? 'fm-balance-chart-bar-zero' : undefined,
                fill,
              }),
              showLabel
                ? h(
                    'text',
                    {
                      x: x + bw / 2,
                      y: height - 5,
                      className: 'fm-balance-axis-text',
                      textAnchor: 'middle',
                    },
                    String(dayRow.date || '').slice(5),
                  )
                : null,
            )
          }),
        ),
      )
    }

    return h(
      'div',
      {
        className: 'fm-dialog fm-balance-modal-backdrop' + (props.closing ? ' is-closing' : ''),
        role: 'dialog',
        'aria-modal': 'true',
        onClick: (event) => {
          event.stopPropagation()
          if (event.target === event.currentTarget) props.onClose()
        },
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
        },
      },
      h(
        'div',
        {
          className: 'fm-dialog-card fm-balance-modal-card fm-balance-modal-wide',
          onClick: (event) => event.stopPropagation(),
        },
        h(
          'div',
          { className: 'fm-balance-modal-head' },
          h('div', { className: 'fm-dialog-title', style: { marginBottom: 0 } }, '消费记录（全部）'),
          h('button', { type: 'button', className: 'fm-dialog-btn', onClick: props.onClose }, '关闭'),
        ),
        loading && !records
          ? h('div', { className: 'fm-balance-muted', style: { padding: '12px 0' } }, '正在加载消费记录…')
          : error && !records
            ? h('div', { className: 'fm-balance-error', style: { padding: '12px 0' } }, error)
            : h(
                'div',
                { className: 'fm-balance-modal-scroll' },
                h(
                  'div',
                  { className: 'fm-balance-overview' },
                  h('div', { className: 'fm-balance-muted' }, '全部记录合计'),
                  h('div', { className: 'fm-balance-overview-num fm-balance-num' }, overviewTotalText),
                  h(
                    'div',
                    { className: 'fm-balance-muted' },
                    '共 ' +
                      allEvents.length +
                      ' 笔明细' +
                      (maxDay ? ' · 峰值 ' + maxDay.date + ' ' + formatMoney(maxDay.total, maxDay.currency) : ''),
                  ),
                  h(
                    'div',
                    { className: 'fm-balance-muted' },
                    '按各日标注口径汇总；本机模型明细为估算，与账户余额观测范围不同。',
                  ),
                ),
                h(
                  'div',
                  { className: 'fm-balance-collapse' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-balance-collapse-btn',
                      onClick: () => setChartsOpen((v) => !v),
                    },
                    h('span', null, '统计图表（近30天 / 模型占比）'),
                    h('span', null, chartsOpen ? '▾' : '▸'),
                  ),
                  chartsOpen
                    ? h(
                        'div',
                        { className: 'fm-balance-collapse-body' },
                        renderBarChart(),
                        renderRatioSection(
                          '今日模型费用 · 估算',
                          todayAgg,
                          (records && records.today && records.today.modelTotal) || 0,
                        ),
                        renderRatioSection('近7天模型费用 · 估算', sevenAgg, sevenModelTotal),
                      )
                    : null,
                ),
                h(
                  'div',
                  { className: 'fm-balance-collapse' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-balance-collapse-btn',
                      onClick: () => setDetailsOpen((v) => !v),
                    },
                    h('span', null, '每日与逐条明细'),
                    h('span', null, detailsOpen ? '▾' : '▸'),
                  ),
                  detailsOpen
                    ? h(
                        'div',
                        { className: 'fm-balance-collapse-body' },
                        h('input', {
                          type: 'text',
                          className: 'fm-dialog-input',
                          style: { marginBottom: '8px' },
                          placeholder: '搜索：日期（如 11-24）或模型名，过滤逐条明细…',
                          value: query,
                          onChange: (event) => {
                            setQuery(event.target.value)
                            setLimitDays(20)
                          },
                          onKeyDown: (event) => event.stopPropagation(),
                        }),
                        visibleGroups.length === 0
                          ? h('div', { className: 'fm-balance-muted' }, '没有匹配的消费记录')
                          : visibleGroups.map(({ day, events }) => {
                              const open = Boolean(expandedDays[day.date] || query.trim())
                              const shownEvents = events.slice(0, 100)
                              return h(
                                'div',
                                {
                                  key: day.date,
                                  className:
                                    'fm-balance-day-group' +
                                    (highlightDay === day.date ? ' fm-balance-day-highlight' : ''),
                                },
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'fm-balance-day-head',
                                    title: (day.label || '本地估算') + (day.historyHint ? ' · ' + day.historyHint : ''),
                                    onClick: () => toggleDay(day.date),
                                  },
                                  h(
                                    'span',
                                    { className: 'fm-balance-day-title' },
                                    day.date + (events.length > 0 ? ' (' + events.length + ')' : ''),
                                  ),
                                  h('span', { className: 'fm-balance-num' }, formatMoney(day.total, day.currency)),
                                  h('span', { className: 'fm-balance-chev' }, open ? '▾' : '▸'),
                                ),
                                open
                                  ? h(
                                      'div',
                                      { className: 'fm-balance-day-events' },
                                      shownEvents.length === 0
                                        ? h('div', { className: 'fm-balance-muted' }, '该日仅保留日总额记录')
                                        : shownEvents.map((ev, idx) =>
                                            h(
                                              'div',
                                              { key: String(ev.ts || idx) + '-' + idx, className: 'fm-balance-ev-row' },
                                              h(
                                                'span',
                                                { className: 'fm-balance-ev-model', title: String(ev.model || '未知') },
                                                (formatEventTime(ev.ts) ? formatEventTime(ev.ts) + '  ' : '') +
                                                  usageModelLabel(ev.model),
                                              ),
                                              h(
                                                'span',
                                                {
                                                  className: 'fm-balance-num',
                                                  title: '本地估算：' + Number(ev.cost || 0).toFixed(8) + ' CNY',
                                                },
                                                formatMoney(ev.cost, 'CNY'),
                                              ),
                                            ),
                                          ),
                                      events.length > 100
                                        ? h(
                                            'div',
                                            { className: 'fm-balance-muted' },
                                            '… 该日共 ' + events.length + ' 条，仅展示前 100 条',
                                          )
                                        : null,
                                    )
                                  : null,
                              )
                            }),
                        filtered.groups.length > visibleGroups.length
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'fm-dialog-btn',
                                style: { marginTop: '8px', width: '100%' },
                                onClick: () => setLimitDays((n) => n + 20),
                              },
                              '加载更早记录（剩余 ' + (filtered.groups.length - visibleGroups.length) + ' 天）',
                            )
                          : null,
                      )
                    : null,
                ),
              ),
      ),
    )
  }

  function ReconcileModal(props) {
    const [loading, setLoading] = React.useState(true)
    const [busy, setBusy] = React.useState(false)
    useModalEscape(() => {
      if (!busy && props.onClose) props.onClose()
    })
    const [days, setDays] = React.useState([])
    const [selectedDay, setSelectedDay] = React.useState('')
    const [credits, setCredits] = React.useState('')
    const [otherDebits, setOtherDebits] = React.useState('0')
    const [confirmed, setConfirmed] = React.useState(false)
    const [statusMsg, setStatusMsg] = React.useState('')

    function loadAdjustments() {
      setLoading(true)
      setStatusMsg('')
      rpc('balanceAdjustmentsGet')
        .then((res) => {
          if (!res || !res.ok) throw new Error((res && res.error) || '读取校正数据失败')
          const list = Array.isArray(res.days) ? res.days : []
          setDays(list)
          const currentPick = list.find((d) => d.day === selectedDay) || list[0] || null
          if (currentPick) {
            setSelectedDay(currentPick.day)
            setCredits(currentPick.credits == null ? '' : String(currentPick.credits))
            setOtherDebits(currentPick.otherDebits == null ? '0' : String(currentPick.otherDebits))
            setConfirmed(false)
          }
          if (res.error) setStatusMsg('余额暂未刷新：' + res.error)
          setLoading(false)
        })
        .catch((err) => {
          setStatusMsg(String((err && err.message) || err || '读取失败'))
          setLoading(false)
        })
    }

    React.useEffect(() => {
      loadAdjustments()
    }, [])

    const selected = days.find((row) => row.day === selectedDay) || null

    function onDayChange(day) {
      setSelectedDay(day)
      const found = days.find((row) => row.day === day)
      if (found) {
        setCredits(found.credits == null ? '' : String(found.credits))
        setOtherDebits(found.otherDebits == null ? '0' : String(found.otherDebits))
        setConfirmed(false)
      }
    }

    let previewText = '填写完整金额后显示校正预览'
    if (selected && credits.trim() !== '' && Number.isFinite(Number(credits)) && Number.isFinite(Number(otherDebits))) {
      const amount =
        Number(selected.openingBalance) + Number(credits) - Number(otherDebits || 0) - Number(selected.currentBalance)
      previewText =
        amount < -0.000000005
          ? '校正后消费为负数，请核对统计起点与累计到账金额'
          : '校正后消费：' + formatMoney(Math.max(0, amount), selected.currency)
    }

    function submit(action) {
      if (busy || !selected) return
      if (action !== 'reset' && !confirmed) {
        setStatusMsg('请先勾选确认，核对本统计区间的全部余额调整。')
        return
      }
      setBusy(true)
      setStatusMsg('')
      rpc('balanceAdjustmentsSave', {
        day: selected.day,
        revision: selected.revision,
        action,
        credits: credits.trim(),
        otherDebits: otherDebits.trim() || '0',
        confirmed,
      })
        .then((res) => {
          if (!res || !res.ok) throw new Error((res && res.error) || '保存失败')
          setBusy(false)
          if (props.onSaved) props.onSaved(res.summary)
          props.onClose()
        })
        .catch((err) => {
          setBusy(false)
          setStatusMsg(String((err && err.message) || err || '保存失败'))
        })
    }

    return h(
      'div',
      {
        className: 'fm-dialog fm-balance-modal-backdrop' + (props.closing ? ' is-closing' : ''),
        role: 'dialog',
        'aria-modal': 'true',
        onClick: (event) => {
          event.stopPropagation()
          if (event.target === event.currentTarget && !busy) props.onClose()
        },
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
        },
      },
      h(
        'div',
        { className: 'fm-dialog-card fm-balance-modal-card', onClick: (event) => event.stopPropagation() },
        h('div', { className: 'fm-dialog-title' }, '余额校正 · DeepSeek'),
        h(
          'div',
          { className: 'fm-balance-muted', style: { marginBottom: '10px' } },
          '核对统计区间内的全部到账与非调用扣减后，重新计算当日消费。此操作仅修正本地账本，不会修改 DeepSeek 账户余额。',
        ),
        loading
          ? h('div', { className: 'fm-balance-muted', style: { padding: '8px 0' } }, '正在刷新余额并读取观测记录…')
          : !selected
            ? h(
                'div',
                { className: 'fm-balance-muted', style: { padding: '8px 0' } },
                '尚无可校正的余额观测记录。请先成功查询一次余额。',
              )
            : h(
                'div',
                { className: 'fm-balance-form' },
                h(
                  'label',
                  { className: 'fm-balance-field' },
                  h('span', { className: 'fm-balance-field-label' }, '日期'),
                  h(
                    'select',
                    {
                      className: 'fm-dialog-input',
                      style: { marginBottom: 0 },
                      value: selectedDay,
                      onChange: (event) => onDayChange(event.target.value),
                    },
                    days.map((row) =>
                      h('option', { key: row.day, value: row.day }, row.day + ' · ' + (row.label || '')),
                    ),
                  ),
                ),
                h(
                  'div',
                  { className: 'fm-balance-info-box' },
                  h('div', null, '统计起点：' + formatBeijingDateTime(selected.firstObservedAt)),
                  h('div', null, '最近观测：' + formatBeijingDateTime(selected.lastObservedAt)),
                  h(
                    'div',
                    null,
                    '起点余额 ' +
                      formatMoney(selected.openingBalance, selected.currency) +
                      ' → 当前余额 ' +
                      formatMoney(selected.currentBalance, selected.currency),
                  ),
                  h('div', null, '当前：' + selected.label + ' ' + formatMoney(selected.amount, selected.currency)),
                ),
                h(
                  'label',
                  { className: 'fm-balance-field' },
                  h('span', { className: 'fm-balance-field-label' }, '累计到账（充值/赠金）'),
                  h('input', {
                    type: 'text',
                    inputMode: 'decimal',
                    className: 'fm-dialog-input',
                    style: { marginBottom: 0 },
                    placeholder: '未到账请填 0',
                    value: credits,
                    onChange: (event) => setCredits(event.target.value),
                    onKeyDown: (event) => event.stopPropagation(),
                  }),
                ),
                h(
                  'label',
                  { className: 'fm-balance-field' },
                  h('span', { className: 'fm-balance-field-label' }, '非调用扣减（到期/退回）'),
                  h('input', {
                    type: 'text',
                    inputMode: 'decimal',
                    className: 'fm-dialog-input',
                    style: { marginBottom: 0 },
                    placeholder: '没有请填 0',
                    value: otherDebits,
                    onChange: (event) => setOtherDebits(event.target.value),
                    onKeyDown: (event) => event.stopPropagation(),
                  }),
                ),
                h('div', { className: 'fm-balance-preview-line' }, previewText),
                h(
                  'label',
                  { className: 'fm-balance-check-row' },
                  h('input', {
                    type: 'checkbox',
                    checked: confirmed,
                    onChange: (event) => setConfirmed(event.target.checked),
                  }),
                  h('span', null, '我已核对本统计区间的全部到账和非调用扣减'),
                ),
              ),
        statusMsg ? h('div', { className: 'fm-balance-error', style: { marginTop: '8px' } }, statusMsg) : null,
        h(
          'div',
          { className: 'fm-dialog-actions', style: { marginTop: '14px' } },
          h(
            'button',
            { type: 'button', className: 'fm-dialog-btn', disabled: busy, onClick: loadAdjustments },
            '重新读取',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-dialog-btn',
              disabled: busy || !selected || !selected.correctedAt,
              onClick: () => submit('reset'),
            },
            '撤销该日校正',
          ),
          h('button', { type: 'button', className: 'fm-dialog-btn', disabled: busy, onClick: props.onClose }, '取消'),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-dialog-btn primary',
              disabled: busy || !selected,
              onClick: () => submit('save'),
            },
            '保存校正',
          ),
        ),
      ),
    )
  }

  function ReminderSettingsModal(props) {
    const isAlert = props.kind === 'alert'
    const current = (props.settings && props.settings[props.kind]) || {}
    const [on, setOn] = React.useState(current.on !== false)
    const [threshold, setThreshold] = React.useState(String(isAlert ? (current.below ?? 5) : (current.amount ?? 10)))
    const [msg, setMsg] = React.useState(current.msg || (isAlert ? DEFAULT_ALERT_MSG : DEFAULT_BUDGET_MSG))
    const [topUpUrl, setTopUpUrl] = React.useState(isAlert ? (current.topUpUrl ?? DEFAULT_TOP_UP_URL) : '')
    const [autoClose, setAutoClose] = React.useState(Boolean(current.autoClose))
    const [ttlSec, setTtlSec] = React.useState(String(current.ttlSec ?? 8))
    const [busy, setBusy] = React.useState(false)
    const [error, setError] = React.useState('')
    useModalEscape(() => {
      if (!busy && props.onClose) props.onClose()
    })

    const thresholdNum = Number(threshold)
    const previewText = renderReminderText(
      msg,
      isAlert
        ? { below: Number.isFinite(thresholdNum) ? thresholdNum : threshold }
        : { amount: Number.isFinite(thresholdNum) ? thresholdNum : threshold },
    )

    function resetDefaults() {
      setOn(true)
      setThreshold(isAlert ? '5' : '10')
      setMsg(isAlert ? DEFAULT_ALERT_MSG : DEFAULT_BUDGET_MSG)
      if (isAlert) setTopUpUrl(DEFAULT_TOP_UP_URL)
      setAutoClose(false)
      setTtlSec('8')
      setError('')
    }

    function testBubble() {
      if (!props.onTestBubble) return
      props.onTestBubble({
        kind: props.kind,
        title: isAlert ? '余额预警（测试）' : '今日预算提醒（测试）',
        text: previewText || (isAlert ? DEFAULT_ALERT_MSG : DEFAULT_BUDGET_MSG),
        autoClose,
        ttlSec: Math.max(0, Math.round(Number(ttlSec) || 0)),
        topUpUrl: isAlert ? topUpUrl.trim() : '',
      })
    }

    function save() {
      if (busy) return
      const numVal = Number(threshold)
      if (!Number.isFinite(numVal) || numVal < 0) {
        setError((isAlert ? '余额阈值' : '预算阈值') + '必须是非负数字')
        return
      }
      const ttlVal = Number(ttlSec)
      if (!Number.isFinite(ttlVal) || ttlVal < 0 || ttlVal > 86400) {
        setError('自动关闭秒数须在 0–86400 之间')
        return
      }
      setBusy(true)
      setError('')
      const section = isAlert
        ? {
            on,
            below: numVal,
            msg: msg.trim() || DEFAULT_ALERT_MSG,
            topUpUrl: topUpUrl.trim(),
            autoClose,
            ttlSec: Math.round(ttlVal),
          }
        : {
            on,
            amount: numVal,
            msg: msg.trim() || DEFAULT_BUDGET_MSG,
            autoClose,
            ttlSec: Math.round(ttlVal),
          }
      rpc('balanceSettingsSave', { [props.kind]: section })
        .then((res) => {
          if (!res || !res.ok) throw new Error((res && res.error) || '保存失败')
          setBusy(false)
          if (props.onSaved) props.onSaved(res.settings)
          props.onClose()
        })
        .catch((err) => {
          setBusy(false)
          setError(String((err && err.message) || err || '保存失败'))
        })
    }

    return h(
      'div',
      {
        className: 'fm-dialog fm-balance-modal-backdrop' + (props.closing ? ' is-closing' : ''),
        role: 'dialog',
        'aria-modal': 'true',
        onClick: (event) => {
          event.stopPropagation()
          if (event.target === event.currentTarget && !busy) props.onClose()
        },
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
        },
      },
      h(
        'div',
        { className: 'fm-dialog-card fm-balance-modal-card', onClick: (event) => event.stopPropagation() },
        h('div', { className: 'fm-dialog-title' }, isAlert ? '余额预警设置' : '今日预算提醒设置'),
        h(
          'div',
          { className: 'fm-balance-form' },
          h(
            'label',
            { className: 'fm-balance-check-row' },
            h('input', {
              type: 'checkbox',
              checked: on,
              onChange: (event) => setOn(event.target.checked),
            }),
            h('span', null, isAlert ? '启用余额预警提醒气泡' : '启用今日预算提醒气泡'),
          ),
          h(
            'label',
            { className: 'fm-balance-field' },
            h(
              'span',
              { className: 'fm-balance-field-label' },
              isAlert ? '触发阈值（余额 ≤ 元）' : '触发阈值（今日消费 ≥ 元）',
            ),
            h('input', {
              type: 'number',
              min: '0',
              step: '0.5',
              className: 'fm-dialog-input',
              style: { marginBottom: 0 },
              value: threshold,
              onChange: (event) => setThreshold(event.target.value),
              onKeyDown: (event) => event.stopPropagation(),
            }),
          ),
          h(
            'label',
            { className: 'fm-balance-field' },
            h(
              'span',
              { className: 'fm-balance-field-label' },
              '提醒内容（可用占位符 ' + (isAlert ? '{below}' : '{amount}') + '）',
            ),
            h('textarea', {
              rows: 3,
              className: 'fm-dialog-input fm-balance-textarea',
              value: msg,
              onChange: (event) => setMsg(event.target.value),
              onKeyDown: (event) => event.stopPropagation(),
            }),
          ),
          isAlert
            ? h(
                'label',
                { className: 'fm-balance-field' },
                h('span', { className: 'fm-balance-field-label' }, '充值链接（可选，留空则不显示跳转按钮）'),
                h('input', {
                  type: 'url',
                  className: 'fm-dialog-input',
                  style: { marginBottom: 0 },
                  placeholder: 'https://platform.deepseek.com/top_up',
                  value: topUpUrl,
                  onChange: (event) => setTopUpUrl(event.target.value),
                  onKeyDown: (event) => event.stopPropagation(),
                }),
              )
            : null,
          h(
            'div',
            { className: 'fm-balance-inline-row' },
            h(
              'label',
              { className: 'fm-balance-check-row', style: { flex: '1' } },
              h('input', {
                type: 'checkbox',
                checked: autoClose,
                onChange: (event) => setAutoClose(event.target.checked),
              }),
              h('span', null, '自动关闭气泡'),
            ),
            h('input', {
              type: 'number',
              min: '0',
              max: '86400',
              step: '1',
              className: 'fm-dialog-input',
              style: { width: '78px', marginBottom: 0 },
              disabled: !autoClose,
              value: ttlSec,
              onChange: (event) => setTtlSec(event.target.value),
              onKeyDown: (event) => event.stopPropagation(),
            }),
            h('span', { className: 'fm-balance-muted' }, '秒'),
          ),
          h(
            'div',
            { className: 'fm-balance-info-box' },
            h('div', { className: 'fm-balance-muted' }, '预览：'),
            h('div', null, previewText || '—'),
          ),
        ),
        error ? h('div', { className: 'fm-balance-error', style: { marginTop: '8px' } }, error) : null,
        h(
          'div',
          { className: 'fm-dialog-actions', style: { marginTop: '14px' } },
          h('button', { type: 'button', className: 'fm-dialog-btn', disabled: busy, onClick: testBubble }, '测试气泡'),
          h(
            'button',
            { type: 'button', className: 'fm-dialog-btn', disabled: busy, onClick: resetDefaults },
            '恢复默认',
          ),
          h('button', { type: 'button', className: 'fm-dialog-btn', disabled: busy, onClick: props.onClose }, '取消'),
          h('button', { type: 'button', className: 'fm-dialog-btn primary', disabled: busy, onClick: save }, '保存'),
        ),
      ),
    )
  }

  function ApiKeyModal(props) {
    const [keyValue, setKeyValue] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [error, setError] = React.useState('')
    useModalEscape(() => {
      if (!busy && props.onClose) props.onClose()
    })

    function submitSave() {
      if (busy) return
      const trimmed = keyValue.trim()
      if (!trimmed) {
        setError('请输入 DeepSeek API Key')
        return
      }
      setBusy(true)
      setError('')
      rpc('balanceKeySave', { keyValue: trimmed })
        .then((res) => {
          if (!res || !res.ok) throw new Error((res && res.error) || '保存失败')
          setBusy(false)
          if (props.onSaved) props.onSaved(res)
          props.onClose()
        })
        .catch((err) => {
          setBusy(false)
          setError(String((err && err.message) || err || '保存失败'))
        })
    }

    function submitRemove() {
      if (busy) return
      setBusy(true)
      setError('')
      rpc('balanceKeySave', { remove: true })
        .then((res) => {
          if (!res || !res.ok) throw new Error((res && res.error) || '删除失败')
          setBusy(false)
          if (props.onSaved) props.onSaved(res)
          props.onClose()
        })
        .catch((err) => {
          setBusy(false)
          setError(String((err && err.message) || err || '删除失败'))
        })
    }

    return h(
      'div',
      {
        className: 'fm-dialog fm-balance-modal-backdrop' + (props.closing ? ' is-closing' : ''),
        role: 'dialog',
        'aria-modal': 'true',
        onClick: (event) => {
          event.stopPropagation()
          if (event.target === event.currentTarget && !busy) props.onClose()
        },
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
        },
      },
      h(
        'div',
        { className: 'fm-dialog-card fm-balance-modal-card', onClick: (event) => event.stopPropagation() },
        h('div', { className: 'fm-dialog-title' }, 'DeepSeek API Key 配置'),
        h(
          'div',
          { className: 'fm-balance-muted', style: { marginBottom: '10px' } },
          props.hasKey
            ? '当前状态：已配置 DEEPSEEK_API_KEY（写入 DSH 宿主凭据服务，不落盘到插件配置）。'
            : '当前状态：未配置 DEEPSEEK_API_KEY（自动回退到 DSH 账号登录态查询余额）。',
        ),
        h('input', {
          type: 'password',
          className: 'fm-dialog-input',
          placeholder: props.hasKey ? '输入新 Key 以覆盖（留空则保持不变）' : '输入 sk-…',
          value: keyValue,
          autoFocus: true,
          onChange: (event) => setKeyValue(event.target.value),
          onKeyDown: (event) => {
            event.stopPropagation()
            if (event.key === 'Enter') {
              event.preventDefault()
              submitSave()
            } else if (event.key === 'Escape' && !busy) {
              event.preventDefault()
              if (props.onClose) props.onClose()
            }
          },
        }),
        error ? h('div', { className: 'fm-balance-error', style: { marginBottom: '10px' } }, error) : null,
        h(
          'div',
          { className: 'fm-dialog-actions' },
          props.hasKey
            ? h(
                'button',
                { type: 'button', className: 'fm-dialog-btn', disabled: busy, onClick: submitRemove },
                '删除已存密钥',
              )
            : null,
          h('button', { type: 'button', className: 'fm-dialog-btn', disabled: busy, onClick: props.onClose }, '取消'),
          h(
            'button',
            { type: 'button', className: 'fm-dialog-btn primary', disabled: busy, onClick: submitSave },
            '保存并刷新',
          ),
        ),
      ),
    )
  }

  return { MoreRecordsModal, ReconcileModal, ReminderSettingsModal, ApiKeyModal }
}

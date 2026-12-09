/**
 * Global AI Summary, Compact & Search Token Usage Ledger modal (`src/ai/usage-ledger-modal.js`).
 *
 * Mirrors Prism's real token usage ledger design while adding diagnostic /
 * auto-retry visibility and KPI summaries across all shared `streamLlmText`
 * background features (turn summary, user summary, AI search, card summary,
 * notification reply summary, supervisor briefing/chat).
 *
 * Zero module-level mutable state.
 */

export const AI_USAGE_KIND_LABELS = Object.freeze({
  'turn-summary': '回复精简',
  'user-summary': '用户精简',
  'turn-search': 'AI 精选搜索',
  'card-summary': '卡片摘要',
  'reply-summary': '通知摘要',
  'supervisor-briefing': '总管简报',
  'supervisor-chat': '总管标题',
})

const KIND_FILTER_OPTIONS = Object.freeze([
  { value: 'all', label: '全部类型' },
  { value: 'turn-summary', label: '回复精简' },
  { value: 'user-summary', label: '用户精简' },
  { value: 'turn-search', label: 'AI 精选搜索' },
  { value: 'card-summary', label: '卡片摘要' },
  { value: 'reply-summary', label: '通知摘要' },
  { value: 'supervisor-briefing', label: '总管简报' },
  { value: 'supervisor-chat', label: '总管标题' },
])

export function formatAiUsageKind(kind) {
  const key = String(kind || '').trim()
  return (key && AI_USAGE_KIND_LABELS[key]) || key || '其他'
}

export function formatAiUsageToken(value) {
  if (value === null || value === undefined || value === '') return '—'
  const num = Number(value)
  if (!Number.isFinite(num)) return '—'
  return Math.round(num).toLocaleString('en-US')
}

export function formatAiUsageDuration(ms) {
  const num = Number(ms)
  if (!Number.isFinite(num) || num < 0) return '—'
  if (num < 1000) return `${Math.round(num)} ms`
  return `${(num / 1000).toFixed(2)} s`
}

function formatScopeLabel(row) {
  if (!row || typeof row !== 'object') return '—'
  const parts = []
  if (row.sessionId) {
    const sid = String(row.sessionId)
    parts.push(sid.length > 12 ? sid.slice(0, 8) + '…' : sid)
  } else if (row.workspaceId) {
    const wid = String(row.workspaceId)
    parts.push(wid.length > 12 ? wid.slice(0, 8) + '…' : wid)
  }
  if (Number(row.turn) > 0) parts.push(`T#${row.turn}`)
  else if (Number(row.seq) > 0) parts.push(`#${row.seq}`)
  return parts.length > 0 ? parts.join(' · ') : '全局'
}

function formatModelLabel(row) {
  if (!row || typeof row !== 'object') return '—'
  const provider = String(row.provider || '').trim()
  const model = String(row.model || '').trim()
  if (provider && model) return `${provider} · ${model}`
  return model || provider || '—'
}

function formatStatusCell(row) {
  if (!row || typeof row !== 'object') return '—'
  if (row.status === 'ok') {
    if (row.retried) {
      return row.diagMessage || '重试后成功'
    }
    return '成功'
  }
  return row.diagMessage || row.errorCode || row.status || '失败'
}

function escapeCsvCell(value) {
  let s = String(value == null ? '' : value)
  // Neutralize spreadsheet formula / DDE injection (CWE-1236) while leaving
  // em-dash '—' (U+2014) untouched.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

export function sortAndFilterAiUsageRows(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  const query = String(options.query || '')
    .trim()
    .toLowerCase()
  const kind = String(options.kind || 'all').trim()
  const status = String(options.status || 'all').trim()
  const sortKey = String(options.sortKey || 'createdAt')
  const sortDir = options.sortDir === 'asc' ? 'asc' : 'desc'

  const filtered = list.filter((row) => {
    if (!row || typeof row !== 'object') return false
    if (kind && kind !== 'all' && String(row.kind || '') !== kind) return false
    if (status === 'ok' && row.status !== 'ok') return false
    if (status === 'error' && row.status === 'ok') return false
    if (status === 'retried' && !row.retried) return false
    if (query) {
      const hay = [
        row.model,
        row.provider,
        row.sessionId,
        row.workspaceId,
        formatAiUsageKind(row.kind),
        row.diagMessage,
        row.errorCode,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      if (!hay.includes(query)) return false
    }
    return true
  })

  const nullableNumOf = (row, key) => {
    const val = row[key]
    if (val === null || val === undefined || val === '') return null
    const num = Number(val)
    return Number.isFinite(num) ? num : null
  }

  filtered.sort((a, b) => {
    let diff = 0
    if (sortKey === 'kind' || sortKey === 'model' || sortKey === 'status') {
      const sa = String(a[sortKey] || '')
      const sb = String(b[sortKey] || '')
      diff = sa.localeCompare(sb)
    } else {
      const na = nullableNumOf(a, sortKey)
      const nb = nullableNumOf(b, sortKey)
      // Always sink null/missing numeric cells to the bottom in BOTH asc and desc.
      if (na === null && nb !== null) return 1
      if (nb === null && na !== null) return -1
      if (na !== null && nb !== null) diff = na - nb
    }
    if (diff === 0) diff = (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)
    if (diff === 0) diff = (Number(a.id) || 0) - (Number(b.id) || 0)
    return sortDir === 'asc' ? diff : -diff
  })
  return filtered
}

export function formatAiUsageAsCsv(rows) {
  const headers = [
    '时间',
    '类型',
    '范围',
    '提供方',
    '模型',
    '未命中输入',
    '缓存命中',
    '输出',
    '总计',
    '耗时(ms)',
    '自动重试',
    '状态/诊断',
  ]
  const lines = [headers.map(escapeCsvCell).join(',')]
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue
    const ts = row.createdAt ? new Date(row.createdAt).toISOString() : '—'
    lines.push(
      [
        ts,
        formatAiUsageKind(row.kind),
        formatScopeLabel(row),
        row.provider || '',
        row.model || '—',
        formatAiUsageToken(row.uncachedInputTokens),
        formatAiUsageToken(row.cacheReadTokens),
        formatAiUsageToken(row.outputTokens),
        formatAiUsageToken(row.totalTokens),
        row.durationMs != null ? String(row.durationMs) : '—',
        row.retried ? '是' : '否',
        formatStatusCell(row),
      ]
        .map(escapeCsvCell)
        .join(','),
    )
  }
  return lines.join('\n')
}

export function formatAiUsageAsMarkdown(rows) {
  const lines = [
    '| 时间 | 类型 | 范围 | 模型 | 未命中输入 | 缓存命中 | 输出 | 总计 | 耗时 | 状态 / 诊断 |',
    '| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |',
  ]
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue
    const ts = row.createdAt ? new Date(row.createdAt).toISOString() : '—'
    const esc = (s) =>
      String(s || '—')
        .replace(/[\r\n]+/g, ' ')
        .replace(/\|/g, '\\|')
    lines.push(
      `| ${ts} | ${esc(formatAiUsageKind(row.kind))} | ${esc(formatScopeLabel(row))} | ${esc(formatModelLabel(row))} | ${formatAiUsageToken(row.uncachedInputTokens)} | ${formatAiUsageToken(row.cacheReadTokens)} | ${formatAiUsageToken(row.outputTokens)} | ${formatAiUsageToken(row.totalTokens)} | ${formatAiUsageDuration(row.durationMs)} | ${esc(formatStatusCell(row))} |`,
    )
  }
  return lines.join('\n')
}

export function createAiUsageLedgerModal(deps = {}) {
  const h = deps.h
  const React = deps.React
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const copyText = typeof deps.copyText === 'function' ? deps.copyText : null
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}
  const onClose = typeof deps.onClose === 'function' ? deps.onClose : () => {}

  function AiUsageLedgerModal(props = {}) {
    const initialKind = String(props.initialKind || 'all')
    const [loading, setLoading] = React.useState(false)
    const [error, setError] = React.useState('')
    const [rows, setRows] = React.useState([])
    const [totals, setTotals] = React.useState(null)
    const [query, setQuery] = React.useState('')
    const [kindFilter, setKindFilter] = React.useState(initialKind)
    const [statusFilter, setStatusFilter] = React.useState('all')
    const [sortKey, setSortKey] = React.useState('createdAt')
    const [sortDir, setSortDir] = React.useState('desc')
    const [confirmClear, setConfirmClear] = React.useState(false)
    const mountedRef = React.useRef(true)
    const reqSeqRef = React.useRef(0)

    const fetchLogs = async () => {
      if (!rpc) return
      const reqId = reqSeqRef.current + 1
      reqSeqRef.current = reqId
      setLoading(true)
      setError('')
      try {
        const res = await rpc('aiUsageLogs', { op: 'list', limit: 1000 })
        if (!mountedRef.current || reqSeqRef.current !== reqId) return
        if (res && res.ok !== false) {
          setRows(Array.isArray(res.rows) ? res.rows : [])
          setTotals(res.totals && typeof res.totals === 'object' ? res.totals : null)
        } else {
          setError(String((res && res.error) || '加载账本失败'))
        }
      } catch (err) {
        if (mountedRef.current && reqSeqRef.current === reqId) {
          setError(String((err && err.message) || err || '加载账本失败'))
        }
      } finally {
        if (mountedRef.current && reqSeqRef.current === reqId) setLoading(false)
      }
    }

    const clearLogs = async () => {
      if (!rpc) return
      const reqId = reqSeqRef.current + 1
      reqSeqRef.current = reqId
      const targetKind = kindFilter
      setLoading(true)
      setError('')
      setConfirmClear(false)
      try {
        const res = await rpc('aiUsageLogs', { op: 'clear', kind: targetKind === 'all' ? '' : targetKind, limit: 1000 })
        if (!mountedRef.current || reqSeqRef.current !== reqId) return
        if (res && res.ok === false) {
          setError(String(res.error || '清空账本失败'))
          return
        }
        if (res && Array.isArray(res.rows)) {
          setRows(res.rows)
          setTotals(res.totals && typeof res.totals === 'object' ? res.totals : null)
        } else {
          await fetchLogs()
          if (!mountedRef.current || reqSeqRef.current !== reqId) return
        }
        setTip(
          targetKind === 'all' ? '已清空全部 AI 消耗账本记录' : `已清空「${formatAiUsageKind(targetKind)}」账本记录`,
        )
      } catch (err) {
        if (mountedRef.current && reqSeqRef.current === reqId) {
          setError(String((err && err.message) || err || '清空失败'))
        }
      } finally {
        if (mountedRef.current && reqSeqRef.current === reqId) setLoading(false)
      }
    }

    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        mountedRef.current = true
        fetchLogs().catch(() => {})
        return () => {
          mountedRef.current = false
        }
      }, [])
      React.useEffect(() => {
        setKindFilter(initialKind)
      }, [initialKind])
    }

    const sortedRows = sortAndFilterAiUsageRows(rows, {
      query,
      kind: kindFilter,
      status: statusFilter,
      sortKey,
      sortDir,
    })

    const hasActiveClientFilter = Boolean(query.trim() || kindFilter !== 'all' || statusFilter !== 'all')
    const kindMatchCount =
      kindFilter === 'all' ? rows.length : rows.filter((r) => r && String(r.kind || '') === kindFilter).length
    const isTruncatedWindow = Boolean(totals && Number(totals.count) > rows.length)

    // Use full server SQLite totals when unfiltered and >1,000 rows exist so KPI
    // cards never contradict `全局累计`; reflect active filters live otherwise.
    const kpi = (() => {
      if (!hasActiveClientFilter && isTruncatedWindow && totals) {
        const uncachedIn = Number(totals.uncachedInputTokens) || 0
        const cacheRead = Number(totals.cacheReadTokens) || 0
        const outTok = Number(totals.outputTokens) || 0
        const totalTok = Number(totals.totalTokens) || 0
        const hasTokenData =
          totals.hasTokenData !== undefined
            ? Boolean(totals.hasTokenData)
            : totalTok > 0 || uncachedIn > 0 || outTok > 0
        const promptSum = uncachedIn + cacheRead
        const cachePct = promptSum > 0 ? ((cacheRead / promptSum) * 100).toFixed(1) + '%' : '—'
        return {
          count: Number(totals.count) || 0,
          okCount: Number(totals.okCount) || 0,
          errorCount: Number(totals.errorCount) || 0,
          retriedCount: Number(totals.retriedCount) || 0,
          uncachedIn,
          cacheRead,
          outTok,
          totalTok,
          hasTokenData,
          cachePct,
          avgMs: Number(totals.avgDurationMs) || 0,
          scopeLabel: '全局总 Token',
        }
      }
      let okCount = 0
      let errorCount = 0
      let retriedCount = 0
      let uncachedIn = 0
      let cacheRead = 0
      let outTok = 0
      let totalTok = 0
      let durSum = 0
      let hasTokenData = false
      for (const r of sortedRows) {
        if (r.status === 'ok') okCount += 1
        else errorCount += 1
        if (r.retried) retriedCount += 1
        if (r.uncachedInputTokens !== null && r.uncachedInputTokens !== undefined) {
          uncachedIn += Number(r.uncachedInputTokens) || 0
          hasTokenData = true
        }
        if (r.cacheReadTokens !== null && r.cacheReadTokens !== undefined) {
          cacheRead += Number(r.cacheReadTokens) || 0
          hasTokenData = true
        }
        if (r.outputTokens !== null && r.outputTokens !== undefined) {
          outTok += Number(r.outputTokens) || 0
          hasTokenData = true
        }
        if (r.totalTokens !== null && r.totalTokens !== undefined) {
          totalTok += Number(r.totalTokens) || 0
          hasTokenData = true
        }
        durSum += Number(r.durationMs) || 0
      }
      const promptSum = uncachedIn + cacheRead
      const cachePct = promptSum > 0 ? ((cacheRead / promptSum) * 100).toFixed(1) + '%' : '—'
      const avgMs = sortedRows.length > 0 ? Math.round(durSum / sortedRows.length) : 0
      return {
        count: sortedRows.length,
        okCount,
        errorCount,
        retriedCount,
        uncachedIn,
        cacheRead,
        outTok,
        totalTok,
        hasTokenData,
        cachePct,
        avgMs,
        scopeLabel: hasActiveClientFilter ? '筛选总 Token' : '全局总 Token',
      }
    })()

    const toggleSort = (key) => {
      if (sortKey === key) setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))
      else {
        setSortKey(key)
        setSortDir('desc')
      }
    }

    const sortMark = (key) => (sortKey === key ? (sortDir === 'desc' ? ' ▼' : ' ▲') : '')

    const doCopy = (text, notice) => {
      if (copyText) {
        copyText(text)
        setTip(notice)
      }
    }

    return h(
      'div',
      {
        className: 'fm-ai-ledger-backdrop',
        'data-ai-usage-ledger-modal': '1',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': 'AI 精简与摘要 Token 消耗账本',
        onClick: (event) => {
          if (event && event.target === event.currentTarget) onClose()
        },
      },
      h(
        'div',
        { className: 'fm-ai-ledger-card' },
        h(
          'div',
          { className: 'fm-ai-ledger-head' },
          h(
            'div',
            { className: 'fm-ai-ledger-title-wrap' },
            h('span', { className: 'fm-ai-ledger-title' }, 'AI 精简与搜索 · Token 消耗账本'),
            h(
              'span',
              { className: 'fm-ai-ledger-sub' },
              '全局记录精简回溯、AI 精选搜索及后台摘要模型消耗与自动重试诊断',
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-ai-ledger-close',
              'aria-label': '关闭账本',
              onClick: onClose,
            },
            '×',
          ),
        ),
        h(
          'div',
          { className: 'fm-ai-ledger-body' },
          h(
            'div',
            { className: 'fm-ai-ledger-kpis' },
            h(
              'div',
              { className: 'fm-ai-ledger-kpi' },
              h('div', { className: 'fm-ai-ledger-kpi-label' }, kpi.scopeLabel),
              h(
                'div',
                { className: 'fm-ai-ledger-kpi-val' },
                kpi.hasTokenData ? formatAiUsageToken(kpi.totalTok) : '—',
              ),
              h(
                'div',
                { className: 'fm-ai-ledger-kpi-sub' },
                `输入 ${kpi.hasTokenData ? formatAiUsageToken(kpi.uncachedIn) : '—'} · 输出 ${kpi.hasTokenData ? formatAiUsageToken(kpi.outTok) : '—'}`,
              ),
            ),
            h(
              'div',
              { className: 'fm-ai-ledger-kpi' },
              h('div', { className: 'fm-ai-ledger-kpi-label' }, '调用次数'),
              h('div', { className: 'fm-ai-ledger-kpi-val' }, String(kpi.count)),
              h(
                'div',
                { className: 'fm-ai-ledger-kpi-sub' },
                `成功 ${kpi.okCount} · 失败 ${kpi.errorCount} · 自动重试 ${kpi.retriedCount}`,
              ),
            ),
            h(
              'div',
              { className: 'fm-ai-ledger-kpi' },
              h('div', { className: 'fm-ai-ledger-kpi-label' }, '缓存命中率'),
              h('div', { className: 'fm-ai-ledger-kpi-val' }, kpi.cachePct),
              h(
                'div',
                { className: 'fm-ai-ledger-kpi-sub' },
                `缓存读取 ${kpi.hasTokenData ? formatAiUsageToken(kpi.cacheRead) : '—'}`,
              ),
            ),
            h(
              'div',
              { className: 'fm-ai-ledger-kpi' },
              h('div', { className: 'fm-ai-ledger-kpi-label' }, '平均耗时'),
              h('div', { className: 'fm-ai-ledger-kpi-val' }, kpi.count > 0 ? formatAiUsageDuration(kpi.avgMs) : '—'),
              h(
                'div',
                { className: 'fm-ai-ledger-kpi-sub' },
                totals && Number(totals.count) > 0
                  ? hasActiveClientFilter && isTruncatedWindow
                    ? `基于最近 ${rows.length} / 共 ${totals.count} 条`
                    : `全局累计 ${totals.count} 条`
                  : '持久化本地 SQLite',
              ),
            ),
          ),
          h(
            'div',
            { className: 'fm-ai-ledger-controls' },
            h('input', {
              type: 'text',
              className: 'fm-ai-ledger-input',
              placeholder: '按模型、会话或诊断原因过滤…',
              value: query,
              onChange: (e) => setQuery((e && e.target && e.target.value) || ''),
            }),
            h(
              'select',
              {
                className: 'fm-ai-ledger-select',
                'data-ai-ledger-kind': '1',
                value: kindFilter,
                onChange: (e) => setKindFilter((e && e.target && e.target.value) || 'all'),
              },
              KIND_FILTER_OPTIONS.map((opt) => h('option', { key: opt.value, value: opt.value }, opt.label)),
            ),
            h(
              'select',
              {
                className: 'fm-ai-ledger-select',
                'data-ai-ledger-status': '1',
                value: statusFilter,
                onChange: (e) => setStatusFilter((e && e.target && e.target.value) || 'all'),
              },
              h('option', { value: 'all' }, '全部状态'),
              h('option', { value: 'ok' }, '仅成功'),
              h('option', { value: 'error' }, '仅失败'),
              h('option', { value: 'retried' }, '含自动重试'),
            ),
            h(
              'div',
              { className: 'fm-ai-ledger-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-ai-ledger-btn',
                  disabled: loading,
                  onClick: () => fetchLogs().catch(() => {}),
                },
                loading ? '刷新中…' : '↻ 刷新',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-ai-ledger-btn',
                  disabled: sortedRows.length === 0,
                  onClick: () => doCopy(formatAiUsageAsCsv(sortedRows), '已复制 CSV 账本'),
                },
                '复制 CSV',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-ai-ledger-btn',
                  disabled: sortedRows.length === 0,
                  onClick: () => doCopy(formatAiUsageAsMarkdown(sortedRows), '已复制 Markdown 账本'),
                },
                '复制 Markdown',
              ),
              confirmClear
                ? h(
                    'span',
                    { className: 'fm-ai-ledger-confirm' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-ai-ledger-btn is-danger',
                        disabled: loading,
                        onClick: () => clearLogs().catch(() => {}),
                      },
                      kindFilter === 'all' ? '确认清空全部' : '确认清空当前类型',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-ai-ledger-btn',
                        onClick: () => setConfirmClear(false),
                      },
                      '取消',
                    ),
                  )
                : h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-ai-ledger-btn is-danger-subtle',
                      disabled: loading || kindMatchCount === 0,
                      onClick: () => setConfirmClear(true),
                    },
                    '清空',
                  ),
            ),
          ),
          error ? h('div', { className: 'fm-ai-ledger-error' }, error) : null,
          h(
            'div',
            { className: 'fm-ai-ledger-table-box' },
            sortedRows.length === 0
              ? h(
                  'div',
                  { className: 'fm-ai-ledger-empty' },
                  loading ? '正在读取本地账本…' : '暂无符合条件的 AI 消耗记录',
                )
              : h(
                  'table',
                  { className: 'fm-ai-ledger-table' },
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      h('th', { onClick: () => toggleSort('createdAt') }, '时间' + sortMark('createdAt')),
                      h('th', { onClick: () => toggleSort('kind') }, '类型' + sortMark('kind')),
                      h('th', null, '范围'),
                      h('th', { onClick: () => toggleSort('model') }, '提供方 / 模型' + sortMark('model')),
                      h(
                        'th',
                        { className: 'is-num', onClick: () => toggleSort('uncachedInputTokens') },
                        '未命中输入' + sortMark('uncachedInputTokens'),
                      ),
                      h(
                        'th',
                        { className: 'is-num', onClick: () => toggleSort('cacheReadTokens') },
                        '缓存命中' + sortMark('cacheReadTokens'),
                      ),
                      h(
                        'th',
                        { className: 'is-num', onClick: () => toggleSort('outputTokens') },
                        '输出' + sortMark('outputTokens'),
                      ),
                      h(
                        'th',
                        { className: 'is-num', onClick: () => toggleSort('totalTokens') },
                        '总计' + sortMark('totalTokens'),
                      ),
                      h(
                        'th',
                        { className: 'is-num', onClick: () => toggleSort('durationMs') },
                        '耗时' + sortMark('durationMs'),
                      ),
                      h('th', { onClick: () => toggleSort('status') }, '状态 / 诊断' + sortMark('status')),
                    ),
                  ),
                  h(
                    'tbody',
                    null,
                    sortedRows.map((row) => {
                      const statusText = formatStatusCell(row)
                      const statusClass = row.status !== 'ok' ? 'is-error' : row.retried ? 'is-retried' : 'is-ok'
                      const scopeFull = [
                        row.sessionId ? `会话: ${row.sessionId}` : '',
                        row.workspaceId ? `工作区: ${row.workspaceId}` : '',
                        row.turn ? `轮次: #${row.turn}` : '',
                        row.seq ? `消息序号: ${row.seq}` : '',
                      ]
                        .filter(Boolean)
                        .join(' | ')
                      return h(
                        'tr',
                        { key: String(row.id || `${row.createdAt}-${row.kind}-${row.seq || 0}`) },
                        h('td', null, row.createdAt ? new Date(row.createdAt).toLocaleString() : '—'),
                        h('td', null, h('span', { className: 'fm-ai-ledger-kind-pill' }, formatAiUsageKind(row.kind))),
                        h('td', { title: scopeFull || undefined }, formatScopeLabel(row)),
                        h('td', { title: formatModelLabel(row) }, formatModelLabel(row)),
                        h('td', { className: 'is-num' }, formatAiUsageToken(row.uncachedInputTokens)),
                        h('td', { className: 'is-num' }, formatAiUsageToken(row.cacheReadTokens)),
                        h('td', { className: 'is-num' }, formatAiUsageToken(row.outputTokens)),
                        h('td', { className: 'is-num is-strong' }, formatAiUsageToken(row.totalTokens)),
                        h('td', { className: 'is-num' }, formatAiUsageDuration(row.durationMs)),
                        h(
                          'td',
                          { title: statusText },
                          h('span', { className: 'fm-ai-ledger-status ' + statusClass }, statusText),
                        ),
                      )
                    }),
                  ),
                ),
          ),
        ),
        h(
          'div',
          { className: 'fm-ai-ledger-foot' },
          h(
            'span',
            { className: 'fm-ai-ledger-note' },
            `显示 ${sortedRows.length} / 已载入 ${rows.length} 条 · 真实模型返回计数，缺失项以 — 标示`,
          ),
          h('button', { type: 'button', className: 'fm-ai-ledger-btn is-primary', onClick: onClose }, '关闭'),
        ),
      ),
    )
  }

  return { AiUsageLedgerModal }
}

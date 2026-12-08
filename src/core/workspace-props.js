/**
 * Pure workspace/session display formatting & properties-dialog field builders
 * shared by desktop context menus and the lazy Workspace Manager chunk (Layer 0).
 */

export const EMPTY_METRIC = '—'

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function grouped(value) {
  try {
    const number = Number(value)
    return (number === 0 ? 0 : number).toLocaleString('en-US')
  } catch (error) {
    return String(value)
  }
}

export function formatMetricCount(value) {
  if (!finite(value)) return EMPTY_METRIC
  return grouped(Math.round(value))
}

export function formatMetricTokens(value) {
  if (!finite(value)) return EMPTY_METRIC
  return grouped(Math.round(value))
}

export function formatDurationMs(value) {
  if (!finite(value) || value < 0) return EMPTY_METRIC
  const milliseconds = Math.round(value)
  if (milliseconds < 1000) return milliseconds + 'ms'
  if (value < 10000) {
    const tenths = Math.round(value / 100)
    return tenths < 100 ? (tenths / 10).toFixed(1) + 's' : '10s'
  }
  const totalSeconds = Math.round(value / 1000)
  if (totalSeconds < 60) return totalSeconds + 's'
  const totalMinutes = Math.floor(totalSeconds / 60)
  const restSeconds = totalSeconds % 60
  if (totalMinutes < 60) {
    return totalMinutes + 'm' + (restSeconds > 0 ? ' ' + String(restSeconds).padStart(2, '0') + 's' : '')
  }
  const hours = Math.floor(totalMinutes / 60)
  const restMinutes = totalMinutes % 60
  return hours + 'h' + (restMinutes > 0 ? ' ' + restMinutes + 'm' : '')
}

export function formatTimeSpanMs(value) {
  return formatDurationMs(value)
}

const METRIC_FORMATTERS = Object.freeze({
  fileCount: formatMetricCount,
  sessionCount: formatMetricCount,
  turnCount: formatMetricCount,
  subagentCount: formatMetricCount,
  totalTokens: formatMetricTokens,
  modelDurationMs: formatDurationMs,
  timeSpanMs: formatTimeSpanMs,
})

export function formatMetricByKey(key, value) {
  const formatter = METRIC_FORMATTERS[key]
  return formatter ? formatter(value) : EMPTY_METRIC
}

export function formatRelativeTime(value, now) {
  if (!finite(value) || value <= 0) return EMPTY_METRIC
  const current = finite(now) ? now : Date.now()
  const delta = current - value
  if (delta < 60 * 1000) return '刚刚'
  const minutes = Math.floor(delta / 60000)
  if (minutes < 60) return minutes + ' 分钟前'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + ' 小时前'
  const days = Math.floor(hours / 24)
  if (days < 30) return days + ' 天前'
  const stamp = new Date(value)
  if (Number.isNaN(stamp.getTime())) return EMPTY_METRIC
  const pad = (part) => String(part).padStart(2, '0')
  return stamp.getFullYear() + '-' + pad(stamp.getMonth() + 1) + '-' + pad(stamp.getDate())
}

export function formatFullTime(value) {
  if (!finite(value) || value <= 0) return EMPTY_METRIC
  const stamp = new Date(value)
  if (Number.isNaN(stamp.getTime())) return EMPTY_METRIC
  const pad = (part) => String(part).padStart(2, '0')
  return (
    stamp.getFullYear() +
    '-' +
    pad(stamp.getMonth() + 1) +
    '-' +
    pad(stamp.getDate()) +
    ' ' +
    pad(stamp.getHours()) +
    ':' +
    pad(stamp.getMinutes())
  )
}

export function statusLabel(kind) {
  if (kind === 'pending') return '需处理'
  if (kind === 'busy') return '运行中'
  if (kind === 'unread') return '有新回复'
  return '空闲'
}

export function formatCountLabel(count, unit) {
  const value = finite(count) ? Math.max(0, Math.round(count)) : 0
  return value + ' ' + String(unit || '个工作区')
}

export function metricNumber(row, key) {
  const metric = row && row.metric
  if (!metric || !key) return null
  const value = metric[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return null
}

const METRIC_PENDING_FLAGS = Object.freeze({
  fileCount: 'files',
  sessionCount: 'sessions',
  turnCount: 'turns',
  subagentCount: 'subagents',
  totalTokens: 'tokens',
  modelDurationMs: 'duration',
  timeSpanMs: 'timeSpan',
})

export function metricCellText(row, key) {
  const metric = row && row.metric
  if (!metric) return EMPTY_METRIC
  const pendingFlag = METRIC_PENDING_FLAGS[key]
  if (pendingFlag && metric.pending && typeof metric.pending === 'object' && metric.pending[pendingFlag] === true) {
    return '…'
  }
  return formatMetricByKey(key, metricNumber(row, key))
}

export function workspaceName(row) {
  if (!row) return ''
  const title = row.title || (row.metric && row.metric.title)
  if (title) return String(title)
  const rawPath = String(row.path || (row.metric && row.metric.path) || '')
  const trimmed = rawPath.replace(/[\\/]+$/, '')
  if (!trimmed) return rawPath || String(row.id || '')
  const parts = trimmed.split(/[\\/]/)
  const leaf = parts[parts.length - 1]
  if (!leaf || /^[A-Za-z]:$/.test(leaf)) return rawPath || String(row.id || '')
  return leaf
}

export function workspacePropertiesFields(row) {
  const source = row && typeof row === 'object' ? row : {}
  const metric = source.metric && typeof source.metric === 'object' ? source.metric : source
  const carrier = { metric }
  const updatedAt = Number(metric && metric.updatedAt) || 0
  return [
    { label: '名称', value: workspaceName(source) || EMPTY_METRIC },
    { label: '路径', value: String(source.path || (metric && metric.path) || EMPTY_METRIC) },
    { label: '最新更新', value: updatedAt > 0 ? formatFullTime(updatedAt) : EMPTY_METRIC },
    { label: '文件数', value: metricCellText(carrier, 'fileCount') },
    { label: '会话数', value: metricCellText(carrier, 'sessionCount') },
    { label: '用户轮数', value: metricCellText(carrier, 'turnCount') },
    { label: '子智能体', value: metricCellText(carrier, 'subagentCount') },
    { label: '总 Token', value: metricCellText(carrier, 'totalTokens') },
    { label: '模型用时', value: metricCellText(carrier, 'modelDurationMs') },
    { label: '时间跨度', value: metricCellText(carrier, 'timeSpanMs') },
  ]
}

export function sessionPropertiesFields(session, workspace) {
  const source = session && typeof session === 'object' ? session : {}
  const carrier = { metric: source }
  const updatedAt = Number(source.updatedAt) || 0
  const statusParts = [source.archived === true ? '已归档' : '活跃']
  if (source.pinned === true) statusParts.push('已置顶')
  const wsLabel =
    (workspace && (workspace.title || workspaceName(workspace) || workspace.path)) ||
    source.workspaceTitle ||
    source.cwd ||
    EMPTY_METRIC
  return [
    { label: '会话标题', value: String(source.title || source.sessionTitle || '未命名会话') },
    { label: '所属工作区', value: String(wsLabel) },
    { label: '状态', value: statusParts.join(' · ') },
    { label: '最新更新', value: updatedAt > 0 ? formatFullTime(updatedAt) : EMPTY_METRIC },
    { label: '用户轮数', value: metricCellText(carrier, 'turnCount') },
    { label: '子智能体', value: metricCellText(carrier, 'subagentCount') },
    { label: '总 Token', value: metricCellText(carrier, 'totalTokens') },
    { label: '模型用时', value: metricCellText(carrier, 'modelDurationMs') },
    { label: '时间跨度', value: metricCellText(carrier, 'timeSpanMs') },
  ]
}

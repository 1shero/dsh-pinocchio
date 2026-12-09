/**
 * Properties Pro dialog (`Alt+Enter` / context menu "显示简介").
 *
 * Supports:
 *   - single file (size, bytes, type, created time, modified time, location + copy path);
 *   - single folder (live cancelable async `folderStatsStart`/`Status`/`Cancel`);
 *   - multi-select totals (file/folder count + live async total bytes);
 *   - backwards-compatible fallback for legacy `{ title, fields }` property dialogs.
 */
import { formatDiskBytes } from '../core/format.js'
import { fileTypeLabel, formatDate } from './file-info.js'

export function createPropertiesDialog(deps) {
  const h = deps.h
  const React = deps.React
  const patch = deps.patch
  const t = deps.t
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const copyText = typeof deps.copyText === 'function' ? deps.copyText : null

  function PropertiesDialog(props) {
    const dialog = props.dialog || {}
    const paths = Array.isArray(dialog.paths) ? dialog.paths.filter(Boolean) : []
    const entries = Array.isArray(dialog.entries) ? dialog.entries.filter(Boolean) : []
    const hasAsyncPaths = Boolean(rpc && paths.length > 0)

    const [stats, setStats] = React.useState(null)
    const [copied, setCopied] = React.useState(false)
    const jobIdRef = React.useRef('')

    React.useEffect(() => {
      setStats(null)
      if (!hasAsyncPaths) return undefined
      let alive = true
      let timer = 0

      async function run() {
        try {
          const initial = await rpc('folderStatsStart', { paths })
          if (!alive) {
            if (initial && initial.jobId && !initial.done) {
              rpc('folderStatsCancel', { jobId: initial.jobId }).catch(() => {})
            }
            return
          }
          setStats(initial)
          if (initial && initial.jobId && !initial.done) {
            jobIdRef.current = initial.jobId
            const poll = async () => {
              if (!alive || !jobIdRef.current) return
              try {
                const snap = await rpc('folderStatsStatus', { jobId: jobIdRef.current })
                if (!alive) return
                if (snap) setStats(snap)
                if (!snap || snap.done) {
                  jobIdRef.current = ''
                  return
                }
                timer = setTimeout(poll, 180)
              } catch {
                jobIdRef.current = ''
              }
            }
            timer = setTimeout(poll, 180)
          }
        } catch {
          /* keep basic entry metadata */
        }
      }
      run()

      return () => {
        alive = false
        if (timer) clearTimeout(timer)
        const activeId = jobIdRef.current
        jobIdRef.current = ''
        if (activeId && rpc) {
          rpc('folderStatsCancel', { jobId: activeId }).catch(() => {})
        }
      }
    }, [hasAsyncPaths, paths.join('|')])

    function close() {
      patch({ dialog: null })
    }

    // Legacy `{ title, fields }` path (preserved for older unit tests and callers).
    if (!hasAsyncPaths && Array.isArray(dialog.fields)) {
      return h(
        'div',
        {
          className: 'fm-dialog' + (props.closing ? ' is-closing' : ''),
          role: 'dialog',
          'aria-modal': 'true',
          onClick: (event) => {
            event.stopPropagation()
            if (event.target === event.currentTarget) close()
          },
        },
        h(
          'div',
          { className: 'fm-dialog-card fm-props-card', onClick: (event) => event.stopPropagation() },
          h('div', { className: 'fm-dialog-title' }, dialog.title),
          h(
            'div',
            { className: 'fm-props' },
            dialog.fields.map((field, index) =>
              h(
                'div',
                { key: index, className: 'fm-props-row' },
                h('span', { className: 'fm-props-label' }, field.label || t(field.labelKey)),
                h('span', { className: 'fm-props-value', title: field.value }, field.value || '—'),
              ),
            ),
          ),
          h(
            'div',
            { className: 'fm-dialog-actions' },
            h('button', { type: 'button', className: 'fm-dialog-btn primary', onClick: close }, t('ok')),
          ),
        ),
      )
    }

    const metaList =
      stats && Array.isArray(stats.entriesMeta) && stats.entriesMeta.length > 0 ? stats.entriesMeta : entries
    const isMulti = paths.length > 1 || metaList.length > 1
    const single = !isMulti ? metaList[0] || entries[0] || { name: dialog.title || '', path: paths[0] || '' } : null
    const title = isMulti
      ? `已选择 ${Math.max(paths.length, metaList.length)} 个项目`
      : (single && single.name) || dialog.title || '简介'

    const running = Boolean(stats && !stats.done)
    const totalBytes = stats ? Number(stats.bytes) || 0 : single && !single.dir ? Number(single.size) || 0 : 0
    const sizeText = running
      ? `${formatDiskBytes(totalBytes)}（计算中…）`
      : stats || (single && !single.dir)
        ? `${formatDiskBytes(totalBytes)} (${totalBytes.toLocaleString()} 字节)${stats && stats.truncated ? ' +' : ''}`
        : '计算中…'

    const dirCountTop = metaList.filter((m) => m && m.dir).length
    const fileCountTop = metaList.length - dirCountTop
    const kindText = isMulti
      ? dirCountTop > 0 && fileCountTop > 0
        ? `多个项目（${dirCountTop} 个文件夹，${fileCountTop} 个文件）`
        : dirCountTop > 0
          ? `${dirCountTop} 个文件夹`
          : `${fileCountTop} 个文件`
      : fileTypeLabel(single)

    const locationText = isMulti
      ? paths.length > 0
        ? paths[0].replace(/[\\/][^\\/]+$/, '') || paths[0]
        : ''
      : (single && single.path) || paths[0] || ''

    const copyPayload = isMulti ? paths.join('\n') : locationText

    function handleCopyPath() {
      if (!copyPayload || !copyText) return
      Promise.resolve(copyText(copyPayload))
        .then((ok) => {
          if (ok !== false) {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          }
        })
        .catch(() => {})
    }

    const rows = [{ label: '类型', value: kindText }]
    rows.push({ label: '大小', value: sizeText })
    if (isMulti || (single && single.dir)) {
      const filesCount = stats ? Number(stats.files) || 0 : 0
      const dirsCount = stats ? Number(stats.dirs) || 0 : 0
      const containsText = stats
        ? `${filesCount.toLocaleString()} 个文件，${dirsCount.toLocaleString()} 个文件夹${running ? '（扫描中…）' : stats.truncated ? '（已达扫描上限）' : ''}`
        : '正在统计…'
      rows.push({ label: '包含', value: containsText })
    }
    if (!isMulti && single) {
      if (single.birthtime) rows.push({ label: '创建时间', value: formatDate(single.birthtime) })
      rows.push({ label: '修改时间', value: formatDate(single.mtime) })
    }
    rows.push({ label: isMulti ? '所在目录' : '位置', value: locationText, isPath: true })

    return h(
      'div',
      {
        className: 'fm-dialog' + (props.closing ? ' is-closing' : ''),
        role: 'dialog',
        'aria-modal': 'true',
        'data-fm-properties-pro': '1',
        onClick: (event) => {
          event.stopPropagation()
          if (event.target === event.currentTarget) close()
        },
        onKeyDown: (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            close()
          }
        },
      },
      h(
        'div',
        { className: 'fm-dialog-card fm-props-card fm-props-pro-card', onClick: (event) => event.stopPropagation() },
        h(
          'div',
          { className: 'fm-props-pro-head' },
          h('div', { className: 'fm-dialog-title', title }, title),
          copyText && copyPayload
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-props-copy-btn' + (copied ? ' is-copied' : ''),
                  'data-fm-copy-path': '1',
                  onClick: handleCopyPath,
                },
                copied ? '已复制 ✓' : isMulti ? '复制全部路径' : '复制路径',
              )
            : null,
        ),
        h(
          'div',
          { className: 'fm-props' },
          rows.map((row, idx) =>
            h(
              'div',
              { key: idx, className: 'fm-props-row' },
              h('span', { className: 'fm-props-label' }, row.label),
              h(
                'span',
                { className: 'fm-props-value' + (row.isPath ? ' is-path' : ''), title: row.value },
                row.value || '—',
              ),
            ),
          ),
        ),
        h(
          'div',
          { className: 'fm-dialog-actions' },
          h('button', { type: 'button', className: 'fm-dialog-btn primary', onClick: close }, t('ok')),
        ),
      ),
    )
  }

  return { PropertiesDialog }
}

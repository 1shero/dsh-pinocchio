/**
 * Frosted 3-mode macOS Finder Batch Rename modal (`替换文本` / `添加文本` / `格式化序列`).
 *
 * Uses pure `computeBatchRenamePlan` from `batch-rename.js` for live before->after
 * preview and conflict / illegal-char blocking.
 */
import { computeBatchRenamePlan } from './batch-rename.js'

export function createBatchRenameDialog(deps) {
  const h = deps.h
  const React = deps.React
  const patch = deps.patch

  function BatchRenameDialog(props) {
    const dialog = props.dialog || {}
    const entries = Array.isArray(dialog.entries) ? dialog.entries : []
    const siblingNames = Array.isArray(dialog.siblingNames) ? dialog.siblingNames : []

    const [mode, setMode] = React.useState('replace')
    const [find, setFind] = React.useState('')
    const [replace, setReplace] = React.useState('')
    const [matchCase, setMatchCase] = React.useState(false)
    const [text, setText] = React.useState('')
    const [position, setPosition] = React.useState('after')
    const [includeExt, setIncludeExt] = React.useState(false)
    const [formatKind, setFormatKind] = React.useState('name-index')
    const [customText, setCustomText] = React.useState('')
    const [startNumber, setStartNumber] = React.useState('1')
    const [location, setLocation] = React.useState('after')
    const [busy, setBusy] = React.useState(false)
    const [errorMsg, setErrorMsg] = React.useState('')

    const plan = React.useMemo(
      () =>
        computeBatchRenamePlan(entries, siblingNames, {
          mode,
          find,
          replace,
          matchCase,
          text,
          position,
          includeExt,
          formatKind,
          customText,
          startNumber: Number.isFinite(Number(startNumber)) && startNumber !== '' ? Math.floor(Number(startNumber)) : 1,
          location,
        }),
      [
        entries,
        siblingNames,
        mode,
        find,
        replace,
        matchCase,
        text,
        position,
        includeExt,
        formatKind,
        customText,
        startNumber,
        location,
      ],
    )

    function dismiss() {
      if (busy) return
      patch({ dialog: null })
    }

    async function submit() {
      if (busy || !plan.valid) return
      setErrorMsg('')
      if (typeof dialog.onConfirm !== 'function') {
        patch({ dialog: null })
        return
      }
      setBusy(true)
      try {
        await dialog.onConfirm(plan.pairs)
        patch({ dialog: null })
      } catch (err) {
        setErrorMsg(String((err && err.message) || err || '批量重命名失败'))
      } finally {
        setBusy(false)
      }
    }

    return h(
      'div',
      {
        className: 'fm-dialog' + (props.closing ? ' is-closing' : ''),
        role: 'dialog',
        'aria-modal': 'true',
        'data-fm-batch-rename': '1',
        onClick: (event) => {
          event.stopPropagation()
          if (event.target === event.currentTarget) dismiss()
        },
        onKeyDown: (event) => {
          event.stopPropagation()
          if (event.key === 'Escape') {
            event.preventDefault()
            dismiss()
          } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault()
            submit()
          }
        },
      },
      h(
        'div',
        { className: 'fm-dialog-card fm-batch-card', onClick: (event) => event.stopPropagation() },
        h(
          'div',
          { className: 'fm-batch-head' },
          h('div', { className: 'fm-dialog-title' }, `批量重命名 ${entries.length} 个项目`),
          h(
            'div',
            { className: 'fm-batch-seg', role: 'tablist' },
            [
              { id: 'replace', label: '替换文本' },
              { id: 'add', label: '添加文本' },
              { id: 'format', label: '格式化' },
            ].map((tab) =>
              h(
                'button',
                {
                  key: tab.id,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': mode === tab.id ? 'true' : 'false',
                  className: 'fm-batch-seg-btn' + (mode === tab.id ? ' active' : ''),
                  onClick: () => setMode(tab.id),
                },
                tab.label,
              ),
            ),
          ),
        ),
        mode === 'replace'
          ? h(
              'div',
              { className: 'fm-batch-form' },
              h(
                'label',
                { className: 'fm-batch-field' },
                h('span', null, '查找'),
                h('input', {
                  type: 'text',
                  className: 'fm-dialog-input',
                  autoFocus: true,
                  placeholder: '要替换的文本',
                  value: find,
                  onChange: (e) => setFind(e.target.value),
                }),
              ),
              h(
                'label',
                { className: 'fm-batch-field' },
                h('span', null, '替换为'),
                h('input', {
                  type: 'text',
                  className: 'fm-dialog-input',
                  placeholder: '新文本（留空则删除匹配内容）',
                  value: replace,
                  onChange: (e) => setReplace(e.target.value),
                }),
              ),
              h(
                'div',
                { className: 'fm-batch-checks' },
                h(
                  'label',
                  { className: 'fm-batch-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: matchCase,
                    onChange: (e) => setMatchCase(e.target.checked),
                  }),
                  h('span', null, '区分大小写'),
                ),
                h(
                  'label',
                  { className: 'fm-batch-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: includeExt,
                    onChange: (e) => setIncludeExt(e.target.checked),
                  }),
                  h('span', null, '包含扩展名'),
                ),
              ),
            )
          : mode === 'add'
            ? h(
                'div',
                { className: 'fm-batch-form' },
                h(
                  'label',
                  { className: 'fm-batch-field' },
                  h('span', null, '添加文本'),
                  h('input', {
                    type: 'text',
                    className: 'fm-dialog-input',
                    autoFocus: true,
                    placeholder: '要插入的前缀或后缀',
                    value: text,
                    onChange: (e) => setText(e.target.value),
                  }),
                ),
                h(
                  'div',
                  { className: 'fm-batch-row' },
                  h(
                    'label',
                    { className: 'fm-batch-field' },
                    h('span', null, '位置'),
                    h(
                      'select',
                      {
                        className: 'fm-dialog-input',
                        value: position,
                        onChange: (e) => setPosition(e.target.value),
                      },
                      h('option', { value: 'after' }, '名称之后'),
                      h('option', { value: 'before' }, '名称之前'),
                    ),
                  ),
                  h(
                    'label',
                    { className: 'fm-batch-check' },
                    h('input', {
                      type: 'checkbox',
                      checked: includeExt,
                      onChange: (e) => setIncludeExt(e.target.checked),
                    }),
                    h('span', null, '包含扩展名'),
                  ),
                ),
              )
            : h(
                'div',
                { className: 'fm-batch-form' },
                h(
                  'div',
                  { className: 'fm-batch-row' },
                  h(
                    'label',
                    { className: 'fm-batch-field' },
                    h('span', null, '名称格式'),
                    h(
                      'select',
                      {
                        className: 'fm-dialog-input',
                        value: formatKind,
                        onChange: (e) => setFormatKind(e.target.value),
                      },
                      h('option', { value: 'name-index' }, '名称和索引 (1, 2, 3)'),
                      h('option', { value: 'name-counter' }, '名称和计数器 (00001)'),
                      h('option', { value: 'name-date' }, '名称和日期'),
                    ),
                  ),
                  h(
                    'label',
                    { className: 'fm-batch-field' },
                    h('span', null, '位置'),
                    h(
                      'select',
                      {
                        className: 'fm-dialog-input',
                        value: location,
                        onChange: (e) => setLocation(e.target.value),
                      },
                      h('option', { value: 'after' }, '名称之后'),
                      h('option', { value: 'before' }, '名称之前'),
                    ),
                  ),
                ),
                h(
                  'div',
                  { className: 'fm-batch-row' },
                  h(
                    'label',
                    { className: 'fm-batch-field', style: { flex: '2 1 0' } },
                    h('span', null, '自定格式'),
                    h('input', {
                      type: 'text',
                      className: 'fm-dialog-input',
                      autoFocus: true,
                      placeholder: '例如：会议纪要',
                      value: customText,
                      onChange: (e) => setCustomText(e.target.value),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'fm-batch-field', style: { flex: '1 1 0' } },
                    h('span', null, '起始编号'),
                    h('input', {
                      type: 'number',
                      min: 0,
                      className: 'fm-dialog-input',
                      value: startNumber,
                      onChange: (e) => setStartNumber(e.target.value),
                    }),
                  ),
                ),
              ),
        h(
          'div',
          { className: 'fm-batch-preview' },
          h('div', { className: 'fm-batch-preview-head' }, h('span', null, '原名称'), h('span', null, '重命名预览')),
          h(
            'div',
            { className: 'fm-batch-preview-list' },
            plan.items.slice(0, 60).map((item, idx) =>
              h(
                'div',
                {
                  key: item.from || idx,
                  className: 'fm-batch-preview-row' + (item.error ? ' is-error' : item.changed ? ' is-changed' : ''),
                },
                h('span', { className: 'fm-batch-old', title: item.oldName }, item.oldName),
                h('span', { className: 'fm-batch-arrow', 'aria-hidden': 'true' }, '→'),
                h(
                  'span',
                  { className: 'fm-batch-new', title: item.error || item.newName },
                  item.error ? `${item.newName || '(空)'} · ${item.error}` : item.newName,
                ),
              ),
            ),
            plan.items.length > 60
              ? h('div', { className: 'fm-batch-more' }, `… 其余 ${plan.items.length - 60} 项`)
              : null,
          ),
        ),
        errorMsg ? h('div', { className: 'fm-batch-err' }, errorMsg) : null,
        h(
          'div',
          { className: 'fm-dialog-actions fm-batch-actions' },
          h(
            'span',
            { className: 'fm-batch-summary' + (plan.errorCount > 0 ? ' is-error' : '') },
            plan.errorCount > 0
              ? `${plan.errorCount} 项存在命名错误或冲突`
              : plan.changedCount > 0
                ? `将重命名 ${plan.changedCount} / ${entries.length} 项`
                : '尚无名称变更',
          ),
          h('button', { type: 'button', className: 'fm-dialog-btn', onClick: dismiss, disabled: busy }, '取消'),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-dialog-btn primary',
              disabled: !plan.valid || busy,
              onClick: submit,
            },
            busy ? '重命名中…' : `重命名 (${plan.changedCount})`,
          ),
        ),
      ),
    )
  }

  return { BatchRenameDialog }
}

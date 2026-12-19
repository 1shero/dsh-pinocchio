/**
 * Schedule Permanent Exclusion & Index Cache Settings Modal
 * (`src/supervisor/workspace-schedule-settings-modal.js`).
 *
 * Layer 2 (`supervisor`), zero module-level mutable state.
 * Reads/writes Host `settings.json` (`schedule` section) via `workspaceScheduleSettings` /
 * `workspaceScheduleSettingsSave`, and triggers safe schedule-only index rebuild via
 * `workspaceScheduleCacheReset` (never wipes LLM phase chapters or turn summaries).
 */
import { renderScheduleIcon } from './workspace-schedule-kit.js'

function formatBytesCompact(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

export function createScheduleSettingsModal({ h, React }) {
  function ScheduleSettingsModal({ rpc, onClose, onSettingsChanged }) {
    const [loading, setLoading] = React.useState(true)
    const [saving, setSaving] = React.useState(false)
    const [rebuilding, setRebuilding] = React.useState(false)
    const [statusMsg, setStatusMsg] = React.useState('')
    const [errorMsg, setErrorMsg] = React.useState('')
    const [prefixInput, setPrefixInput] = React.useState('')
    const [keywordInput, setKeywordInput] = React.useState('')

    const [settings, setSettings] = React.useState({
      hiddenWorkspaceIds: [],
      hiddenPathPrefixes: [],
      hiddenTitleKeywords: [],
      hideInternalByDefault: true,
    })
    const [knownWorkspaces, setKnownWorkspaces] = React.useState([])
    const [cacheStats, setCacheStats] = React.useState(null)
    const mountedRef = React.useRef(true)
    const savingRef = React.useRef(false)

    React.useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
      }
    }, [])

    React.useEffect(() => {
      if (!rpc) {
        setLoading(false)
        return
      }
      setLoading(true)
      setErrorMsg('')
      Promise.resolve(rpc('workspaceScheduleSettings', {}))
        .then((res) => {
          if (!mountedRef.current) return
          setLoading(false)
          if (res && res.ok) {
            setSettings(res.settings || settings)
            setKnownWorkspaces(Array.isArray(res.knownWorkspaces) ? res.knownWorkspaces : [])
            setCacheStats(res.cacheStats || null)
          } else {
            setErrorMsg((res && res.error) || '加载日程设置失败')
          }
        })
        .catch((err) => {
          if (!mountedRef.current) return
          setLoading(false)
          setErrorMsg(String((err && err.message) || err || '加载日程设置失败'))
        })
    }, [rpc])

    const commitSettings = (next) => {
      if (!rpc || savingRef.current) return
      const prev = settings
      savingRef.current = true
      setSaving(true)
      setErrorMsg('')
      setStatusMsg('')
      setSettings(next)
      Promise.resolve(rpc('workspaceScheduleSettingsSave', next))
        .then((res) => {
          savingRef.current = false
          if (!mountedRef.current) return
          setSaving(false)
          if (res && res.ok) {
            setSettings(res.settings || next)
            setKnownWorkspaces(Array.isArray(res.knownWorkspaces) ? res.knownWorkspaces : [])
            setCacheStats(res.cacheStats || null)
            setStatusMsg('已保存并生效')
            if (typeof onSettingsChanged === 'function') onSettingsChanged(res.settings || next)
          } else {
            setSettings(prev)
            setErrorMsg((res && res.error) || '保存日程设置失败')
          }
        })
        .catch((err) => {
          savingRef.current = false
          if (!mountedRef.current) return
          setSaving(false)
          setSettings(prev)
          setErrorMsg(String((err && err.message) || err || '保存日程设置失败'))
        })
    }

    const toggleHiddenWorkspace = (wsId) => {
      if (savingRef.current) return
      const set = new Set(settings.hiddenWorkspaceIds || [])
      if (set.has(wsId)) set.delete(wsId)
      else set.add(wsId)
      commitSettings(Object.assign({}, settings, { hiddenWorkspaceIds: Array.from(set) }))
    }

    const addListRule = (field, rawValue, clearInput) => {
      if (savingRef.current) return
      const val = String(rawValue || '').trim()
      if (!val) return
      clearInput('')
      commitSettings(
        Object.assign({}, settings, {
          [field]: (settings[field] || []).concat([val]),
        }),
      )
    }

    const removeListRule = (field, target) => {
      if (savingRef.current) return
      commitSettings(
        Object.assign({}, settings, {
          [field]: (settings[field] || []).filter((item) => item !== target),
        }),
      )
    }

    const renderRuleSection = ({ field, title, desc, placeholder, emptyText, inputVal, setInputVal }) => {
      const items = settings[field] || []
      const onAdd = () => addListRule(field, inputVal, setInputVal)
      return h(
        'div',
        { className: 'fm-sched-settings-sec' },
        h('div', { className: 'fm-sched-settings-sec-title' }, title),
        h('div', { className: 'fm-sched-settings-desc' }, desc),
        h(
          'div',
          { className: 'fm-sched-prefix-form' },
          h('input', {
            type: 'text',
            className: 'fm-sched-settings-input',
            placeholder,
            value: inputVal,
            onChange: (ev) => setInputVal(ev.target.value),
            onKeyDown: (ev) => {
              if (ev.key === 'Enter') {
                ev.preventDefault()
                onAdd()
              }
            },
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-sched-btn fm-sched-btn-primary',
              disabled: saving || !inputVal.trim(),
              onClick: onAdd,
            },
            renderScheduleIcon(h, 'plus', 12),
            h('span', null, '添加'),
          ),
        ),
        items.length === 0
          ? h('div', { className: 'fm-sched-settings-desc' }, emptyText)
          : h(
              'div',
              { className: 'fm-sched-prefix-list' },
              items.map((item) =>
                h(
                  'div',
                  { key: item, className: 'fm-sched-prefix-row' },
                  h('span', null, item),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-sched-side-micro-btn',
                      disabled: saving,
                      onClick: () => removeListRule(field, item),
                    },
                    renderScheduleIcon(h, 'trash', 11),
                    h('span', null, '移除'),
                  ),
                ),
              ),
            ),
      )
    }

    const handleRebuildCache = () => {
      if (!rpc || rebuilding) return
      setRebuilding(true)
      setErrorMsg('')
      setStatusMsg('')
      Promise.resolve(rpc('workspaceScheduleCacheReset', {}))
        .then((res) => {
          if (!mountedRef.current) return
          setRebuilding(false)
          if (res && res.ok) {
            if (res.cacheStats) setCacheStats(res.cacheStats)
            setStatusMsg('日程索引已清空，关闭后自动重新扫描')
            if (typeof onSettingsChanged === 'function') onSettingsChanged(settings)
          } else {
            setErrorMsg((res && res.error) || '重建索引失败')
          }
        })
        .catch((err) => {
          if (!mountedRef.current) return
          setRebuilding(false)
          setErrorMsg(String((err && err.message) || err || '重建索引失败'))
        })
    }

    return h(
      'div',
      {
        className: 'fm-sched-modal-backdrop',
        'data-fm-sched-settings-modal': '1',
        onClick: (ev) => {
          if (ev && ev.stopPropagation) ev.stopPropagation()
          if (typeof onClose === 'function') onClose()
        },
      },
      h(
        'div',
        {
          className: 'fm-sched-modal',
          onClick: (ev) => ev && ev.stopPropagation && ev.stopPropagation(),
        },
        h(
          'div',
          { className: 'fm-sched-modal-head' },
          h(
            'div',
            { className: 'fm-sched-modal-title' },
            renderScheduleIcon(h, 'settings', 14),
            h('span', null, '日程排除与索引设置'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-sched-icon-btn',
              'data-fm-sched-action': 'close-settings-modal',
              title: '关闭',
              'aria-label': '关闭',
              onClick: () => typeof onClose === 'function' && onClose(),
            },
            renderScheduleIcon(h, 'close', 13),
          ),
        ),
        h(
          'div',
          { className: 'fm-sched-modal-body' },
          h(
            'div',
            { className: 'fm-sched-settings-desc' },
            '以下永久排除规则在 Host 扫描前生效，命中的工作区或会话不会进入日程索引。',
          ),
          errorMsg ? h('div', { className: 'fm-sched-err-bar', role: 'alert' }, errorMsg) : null,
          statusMsg ? h('div', { className: 'fm-sched-settings-status' }, statusMsg) : null,

          // Default internal workspace visibility
          h(
            'div',
            { className: 'fm-sched-settings-sec' },
            h(
              'label',
              { className: 'fm-sched-opts-check' },
              h('span', null, '默认隐藏内部 Agent / 临时工作区'),
              h('input', {
                type: 'checkbox',
                checked: settings.hideInternalByDefault !== false,
                disabled: saving,
                onChange: () =>
                  commitSettings(
                    Object.assign({}, settings, {
                      hideInternalByDefault: !(settings.hideInternalByDefault !== false),
                    }),
                  ),
              }),
            ),
          ),

          // Known workspaces permanent hide list
          h(
            'div',
            { className: 'fm-sched-settings-sec' },
            h('div', { className: 'fm-sched-settings-sec-title' }, '永久排除的工作区'),
            loading
              ? h('div', { className: 'fm-sched-settings-desc' }, '正在加载工作区列表…')
              : knownWorkspaces.length === 0
                ? h('div', { className: 'fm-sched-settings-desc' }, '暂无已知工作区')
                : h(
                    'div',
                    { className: 'fm-sched-settings-ws-list' },
                    knownWorkspaces.map((ws) => {
                      const checked = (settings.hiddenWorkspaceIds || []).includes(ws.id)
                      return h(
                        'label',
                        { key: ws.id, className: 'fm-sched-settings-ws-item' },
                        h('input', {
                          type: 'checkbox',
                          checked,
                          disabled: saving,
                          onChange: () => toggleHiddenWorkspace(ws.id),
                        }),
                        h(
                          'div',
                          { className: 'fm-sched-settings-ws-info' },
                          h(
                            'div',
                            { className: 'fm-sched-settings-ws-name' },
                            h('span', null, ws.name),
                            ws.isInternal ? h('span', { className: 'fm-sched-pop-badge' }, '内部') : null,
                            ws.hiddenByPrefix
                              ? h('span', { className: 'fm-sched-pop-badge is-fork-share' }, '路径命中')
                              : null,
                          ),
                          ws.path ? h('div', { className: 'fm-sched-settings-ws-path' }, ws.path) : null,
                        ),
                      )
                    }),
                  ),
          ),

          renderRuleSection({
            field: 'hiddenPathPrefixes',
            title: '永久排除目录路径前缀',
            desc: '位于这些目录下的所有工作区与会话将被排除。',
            placeholder: '例如 D:\\temp 或 /tmp/scratch',
            emptyText: '暂无目录前缀规则',
            inputVal: prefixInput,
            setInputVal: setPrefixInput,
          }),

          renderRuleSection({
            field: 'hiddenTitleKeywords',
            title: '永久排除标题/首句关键词',
            desc: '会话标题或首条用户消息包含以下关键词（不区分大小写）时自动排除。',
            placeholder: '例如 定时巡检 或 automated',
            emptyText: '暂无关键词规则',
            inputVal: keywordInput,
            setInputVal: setKeywordInput,
          }),

          // Index cache stats & safe schedule-only rebuild
          h(
            'div',
            { className: 'fm-sched-settings-sec' },
            h('div', { className: 'fm-sched-settings-sec-title' }, '日程索引缓存'),
            h(
              'div',
              { className: 'fm-sched-settings-desc' },
              cacheStats
                ? `已索引 ${cacheStats.sessionCount || 0} 个会话 · ${cacheStats.turnCount || 0} 轮 · 数据库 ${formatBytesCompact(cacheStats.dbBytes)}`
                : '仅存储派生时间线索引；重建操作只清空日程索引表，不会删除已划分的阶段章节与摘要。',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-sched-btn',
                'data-fm-sched-action': 'reset-schedule-cache',
                disabled: rebuilding,
                onClick: handleRebuildCache,
              },
              renderScheduleIcon(h, 'refresh', 12),
              h('span', null, rebuilding ? '正在重建…' : '重建日程索引'),
            ),
          ),
        ),
      ),
    )
  }

  return ScheduleSettingsModal
}

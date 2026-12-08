/**
 * Prototype full diagnostics inspector & atomic Reset-All modal (`src/upstream/diag-modal.js`).
 *
 * - Layer `z-index: 9710`, isolated from `state.panelState`
 * - Top bar: `🔍 运行环境探针` (0 Token), `📋 复制完整诊断包`, `📂 打开日志位置`, red `🧹 一键清零` (with explicit confirmation)
 * - Left rail: run history (`仅当前墙 / 全部`)
 * - Right pane: 4 tabs (`总览 & 坐标核验`, `发送 Prompt`, `工具与事件流`, `模型原始输出`)
 *
 * Zero module-level mutable state.
 */
import { dirName } from '../core/paths.js'
import { formatBytesShort as fmtBytes } from './format.js'

function fmtNum(val) {
  return val === null || val === undefined ? '未返回 (null)' : String(val)
}

function fmtTime(ts) {
  if (!ts) return '—'
  try {
    const d = new Date(ts)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
  } catch {
    return String(ts)
  }
}

export function createUpstreamDiagModal(deps = {}) {
  const h = deps.h
  const React = deps.React
  const copyText = typeof deps.copyText === 'function' ? deps.copyText : () => Promise.resolve(false)
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}
  const onOpenLogDir = typeof deps.onOpenLogDir === 'function' ? deps.onOpenLogDir : () => {}
  const onRefresh = typeof deps.onRefresh === 'function' ? deps.onRefresh : () => {}
  const onRunProbe = typeof deps.onRunProbe === 'function' ? deps.onRunProbe : () => {}
  const onResetAll = typeof deps.onResetAll === 'function' ? deps.onResetAll : async () => {}
  const onClose = typeof deps.onClose === 'function' ? deps.onClose : () => {}

  function UpstreamDiagModal(props) {
    const diag = props && props.diag ? props.diag : null
    const [selectedRunId, setSelectedRunId] = React.useState('')
    const [activeTab, setActiveTab] = React.useState('overview') // 'overview' | 'prompt' | 'tools' | 'raw'
    const [confirmResetOpen, setConfirmResetOpen] = React.useState(false)
    const [resetting, setResetting] = React.useState(false)

    const runs = diag && Array.isArray(diag.runs) ? diag.runs : []
    const activeRun = runs.find((r) => r && r.runId === selectedRunId) || runs[0] || null

    React.useEffect(() => {
      if (runs.length > 0 && (!selectedRunId || !runs.some((r) => r && r.runId === selectedRunId))) {
        setSelectedRunId(runs[0].runId || '')
      }
    }, [runs.length, runs[0] && runs[0].runId])

    if (!diag || !diag.open) return null

    const probe = diag.probe || null
    const stop = (e) => e && e.stopPropagation && e.stopPropagation()

    const copyBundle = () => {
      const payload = {
        exportedAt: new Date().toISOString(),
        probe,
        logPath: diag.logPath || '',
        logBytes: diag.logBytes || 0,
        selectedRun: activeRun,
        recentRunCount: runs.length,
      }
      Promise.resolve(copyText(JSON.stringify(payload, null, 2)))
        .then((ok) => setTip(ok === false ? '复制诊断包失败' : '已复制完整诊断包 JSON'))
        .catch(() => setTip('复制诊断包失败'))
    }

    const executeReset = async () => {
      if (resetting) return
      setResetting(true)
      try {
        await onResetAll()
        setConfirmResetOpen(false)
      } finally {
        setResetting(false)
      }
    }

    return h(
      'div',
      {
        className: 'fm-upstream-diag-backdrop',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '溯流原型全量诊断台',
        'data-upstream-diag-modal': '1',
        onPointerDown: stop,
        onMouseDown: (e) => {
          stop(e)
          if (e && e.target === e.currentTarget) onClose()
        },
        onClick: stop,
      },
      h(
        'div',
        { className: 'fm-upstream-diag-card' },
        // Topbar
        h(
          'header',
          { className: 'fm-upstream-diag-head' },
          h('div', { className: 'fm-upstream-diag-title' }, '🩺 溯流 · 原型全量诊断台'),
          h(
            'div',
            { className: 'fm-upstream-diag-tools' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-upstream-pill-btn',
                'data-upstream-diag-probe': '1',
                onClick: () => onRunProbe(diag.cwd || ''),
              },
              '🔍 运行环境探针',
            ),
            h(
              'button',
              { type: 'button', className: 'fm-upstream-pill-btn', onClick: copyBundle },
              '📋 复制完整诊断包',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-upstream-pill-btn',
                onClick: () => {
                  const p = diag.logPath || (probe && probe.diagLogStatus && probe.diagLogStatus.logPath) || ''
                  if (p) onOpenLogDir(dirName(p) || p)
                },
              },
              '📂 打开日志位置',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-upstream-pill-btn is-danger',
                'data-upstream-reset-btn': '1',
                onClick: () => setConfirmResetOpen(true),
              },
              '🧹 一键清零',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-upstream-drawer-close',
                'aria-label': '关闭诊断台',
                onClick: onClose,
              },
              '×',
            ),
          ),
        ),

        // 0-Token Probe badges strip
        probe
          ? h(
              'div',
              { className: 'fm-upstream-probe-strip', 'data-upstream-probe-strip': '1' },
              h(
                'span',
                { className: 'fm-upstream-probe-badge ' + (probe.componentActive ? 'is-ok' : 'is-err') },
                `组件：${probe.componentActive ? '已启用' : '已关闭'}`,
              ),
              h(
                'span',
                { className: 'fm-upstream-probe-badge is-ok' },
                `SQLite：${(probe.dbStatus && probe.dbStatus.boardCount) || 0} 墙 / ${(probe.dbStatus && probe.dbStatus.nodeCount) || 0} 节点 (${fmtBytes(probe.dbStatus && probe.dbStatus.sizeBytes)})`,
              ),
              h(
                'span',
                { className: 'fm-upstream-probe-badge is-ok' },
                `隐藏会话：${(probe.dbStatus && probe.dbStatus.hiddenSessionCount) || 0}`,
              ),
              h(
                'span',
                {
                  className:
                    'fm-upstream-probe-badge ' +
                    (probe.hostCapabilities && probe.hostCapabilities.readonlyPresetId ? 'is-ok' : 'is-warn'),
                },
                `只读预设：${(probe.hostCapabilities && probe.hostCapabilities.readonlyPresetId) || '未命中'}`,
              ),
              h(
                'span',
                { className: 'fm-upstream-probe-badge is-ok' },
                `日志：${fmtBytes(diag.logBytes || (probe.diagLogStatus && probe.diagLogStatus.sizeBytes) || 0)}`,
              ),
            )
          : null,

        // Split body: left run list, right 4-tab inspector
        h(
          'div',
          { className: 'fm-upstream-diag-body' },
          h(
            'aside',
            { className: 'fm-upstream-diag-left' },
            h(
              'div',
              { className: 'fm-upstream-diag-scope' },
              diag.boardId
                ? [
                    h(
                      'button',
                      {
                        key: 'board',
                        type: 'button',
                        className: 'fm-upstream-seg-btn' + (diag.scope === 'board' ? ' active' : ''),
                        onClick: () => onRefresh({ scope: 'board', boardId: diag.boardId }),
                      },
                      '仅当前墙',
                    ),
                    h(
                      'button',
                      {
                        key: 'all',
                        type: 'button',
                        className: 'fm-upstream-seg-btn' + (diag.scope !== 'board' ? ' active' : ''),
                        onClick: () => onRefresh({ scope: 'all', boardId: '' }),
                      },
                      '全部',
                    ),
                  ]
                : h('span', { className: 'fm-upstream-subbar-label' }, `近期全部运行 (${runs.length})`),
            ),
            h(
              'div',
              { className: 'fm-upstream-diag-list' },
              runs.length > 0
                ? runs.map((run) => {
                    const grounding =
                      run.specGuard && Array.isArray(run.specGuard.grounding) ? run.specGuard.grounding : []
                    const verified = grounding.filter((g) => g && g.verified).length
                    const totalMs = (run.timingsMs && run.timingsMs.total) || 0
                    const totalTok =
                      run.usage && run.usage.totalTokens != null ? `${run.usage.totalTokens} tok` : 'tok —'
                    return h(
                      'button',
                      {
                        key: run.runId,
                        type: 'button',
                        className:
                          'fm-upstream-diag-row' +
                          (activeRun && activeRun.runId === run.runId ? ' is-selected' : '') +
                          (run.ok === false ? ' is-err' : ''),
                        onClick: () => setSelectedRunId(run.runId),
                      },
                      h(
                        'div',
                        { className: 'fm-upstream-diag-row-top' },
                        h('span', { className: 'fm-upstream-diag-op' }, `${run.ok ? '✓' : '✗'} ${run.op || 'run'}`),
                        h('span', { className: 'fm-upstream-diag-time' }, fmtTime(run.tsStart)),
                      ),
                      h(
                        'div',
                        { className: 'fm-upstream-diag-row-meta' },
                        `${totalMs}ms · ${(run.toolCalls || []).length} 工具 · ${totalTok}` +
                          (grounding.length > 0 ? ` · 📍${verified}/${grounding.length}` : ''),
                      ),
                    )
                  })
                : h('div', { className: 'fm-upstream-subbar-empty' }, '暂无溯源运行记录'),
            ),
          ),

          h(
            'div',
            { className: 'fm-upstream-diag-right' },
            h(
              'div',
              { className: 'fm-upstream-diag-tabs', role: 'tablist' },
              [
                ['overview', '总览 & 坐标核验'],
                ['prompt', '发送 Prompt'],
                ['tools', '工具与事件流'],
                ['raw', '模型原始输出'],
              ].map(([id, label]) =>
                h(
                  'button',
                  {
                    key: id,
                    type: 'button',
                    role: 'tab',
                    'aria-selected': activeTab === id ? 'true' : 'false',
                    className: 'fm-upstream-diag-tab' + (activeTab === id ? ' active' : ''),
                    onClick: () => setActiveTab(id),
                  },
                  label,
                ),
              ),
            ),
            h(
              'div',
              { className: 'fm-upstream-diag-pane' },
              !activeRun
                ? h('div', { className: 'fm-upstream-subbar-empty' }, '选择左侧一条运行记录查看全量诊断明细')
                : activeTab === 'overview'
                  ? h(
                      'div',
                      { className: 'fm-upstream-diag-overview' },
                      h(
                        'div',
                        { className: 'fm-upstream-diag-kv-grid' },
                        h('div', null, `操作：${activeRun.op} · 模式：${activeRun.sessionMode || '—'}`),
                        h('div', null, `会话：${activeRun.agentSessionId || '—'}`),
                        h('div', null, `工作目录：${activeRun.cwd || '—'}`),
                        h(
                          'div',
                          null,
                          `只读预设：${(activeRun.resolvedPermissionPreset && `${activeRun.resolvedPermissionPreset.id} (${activeRun.resolvedPermissionPreset.sandbox}/${activeRun.resolvedPermissionPreset.status})`) || '—'}`,
                        ),
                        h(
                          'div',
                          null,
                          `分步耗时(ms)：建连 ${(activeRun.timingsMs && activeRun.timingsMs.sessionSetup) || 0} / Agent ${(activeRun.timingsMs && activeRun.timingsMs.agentRun) || 0} / 校验 ${(activeRun.timingsMs && activeRun.timingsMs.specGuardVerify) || 0} / 落盘 ${(activeRun.timingsMs && activeRun.timingsMs.dbPersist) || 0} / 总计 ${(activeRun.timingsMs && activeRun.timingsMs.total) || 0}`,
                        ),
                        h(
                          'div',
                          null,
                          `Token 用量：输入 ${fmtNum(activeRun.usage && activeRun.usage.uncachedInputTokens)} · 缓存读 ${fmtNum(activeRun.usage && activeRun.usage.cacheReadTokens)} · 输出 ${fmtNum(activeRun.usage && activeRun.usage.outputTokens)} · 总计 ${fmtNum(activeRun.usage && activeRun.usage.totalTokens)}`,
                        ),
                      ),
                      activeRun.error
                        ? h(
                            'div',
                            { className: 'fm-upstream-error-bar' },
                            `错误 [${activeRun.error.code || 'ERR'}]: ${activeRun.error.message || ''}`,
                          )
                        : null,
                      activeRun.specGuard
                        ? h(
                            'div',
                            { className: 'fm-upstream-diag-section' },
                            h(
                              'div',
                              { className: 'fm-upstream-diag-sec-title' },
                              `SpecGuard（${activeRun.specGuard.parseMode} · 保留 ${activeRun.specGuard.keptNodeCount}/${activeRun.specGuard.rawNodeCount} 节点 · 过滤红线 ${activeRun.specGuard.filteredAuditCount}）`,
                            ),
                            Array.isArray(activeRun.specGuard.parseWarnings) &&
                              activeRun.specGuard.parseWarnings.length > 0
                              ? h(
                                  'ul',
                                  { className: 'fm-upstream-diag-warns' },
                                  activeRun.specGuard.parseWarnings.map((w, i) => h('li', { key: i }, w)),
                                )
                              : null,
                            Array.isArray(activeRun.specGuard.grounding) && activeRun.specGuard.grounding.length > 0
                              ? h(
                                  'table',
                                  { className: 'fm-upstream-diag-table' },
                                  h(
                                    'thead',
                                    null,
                                    h(
                                      'tr',
                                      null,
                                      h('th', null, '节点'),
                                      h('th', null, '声明路径'),
                                      h('th', null, '行号 / 总行'),
                                      h('th', null, '核验结果'),
                                    ),
                                  ),
                                  h(
                                    'tbody',
                                    null,
                                    activeRun.specGuard.grounding.map((g, i) =>
                                      h(
                                        'tr',
                                        { key: i },
                                        h('td', null, g.nodeId || '—'),
                                        h('td', { title: g.resolvedPath || g.rawPath }, g.rawPath || '—'),
                                        h('td', null, `${g.requestedLines || '—'} / ${g.fileTotalLines ?? '—'}`),
                                        h(
                                          'td',
                                          { className: g.verified ? 'is-ok' : 'is-err' },
                                          g.verified ? '✓ 通过' : `✗ 降级 (${g.downgradeReason || 'unknown'})`,
                                        ),
                                      ),
                                    ),
                                  ),
                                )
                              : h('div', { className: 'fm-upstream-subbar-empty' }, '本次运行无本地坐标声明'),
                          )
                        : null,
                    )
                  : activeTab === 'prompt'
                    ? h(
                        'div',
                        { className: 'fm-upstream-diag-code-wrap' },
                        h(
                          'div',
                          { className: 'fm-upstream-diag-code-bar' },
                          h('span', null, `下发 Prompt（${activeRun.promptChars || 0} 字符）`),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'fm-upstream-pill-btn',
                              onClick: () => copyText(activeRun.promptText || ''),
                            },
                            '复制',
                          ),
                        ),
                        h('pre', { className: 'fm-upstream-diag-pre' }, activeRun.promptText || '(空)'),
                      )
                    : activeTab === 'tools'
                      ? h(
                          'div',
                          { className: 'fm-upstream-diag-tools-pane' },
                          h(
                            'div',
                            { className: 'fm-upstream-diag-sec-title' },
                            `工具调用（${(activeRun.toolCalls || []).length}）`,
                          ),
                          (activeRun.toolCalls || []).length > 0
                            ? (activeRun.toolCalls || []).map((tc, idx) =>
                                h(
                                  'div',
                                  { key: idx, className: 'fm-upstream-diag-tool-item' + (tc.isError ? ' is-err' : '') },
                                  h(
                                    'div',
                                    { className: 'fm-upstream-diag-tool-head' },
                                    h('strong', null, tc.toolName || 'tool'),
                                    h('span', null, `${tc.elapsedMs || 0}ms · ${fmtBytes(tc.resultBytes || 0)}`),
                                  ),
                                  h(
                                    'pre',
                                    { className: 'fm-upstream-diag-tool-args' },
                                    JSON.stringify(tc.args || {}, null, 2),
                                  ),
                                  tc.resultSummary
                                    ? h('div', { className: 'fm-upstream-diag-tool-res' }, tc.resultSummary)
                                    : null,
                                ),
                              )
                            : h('div', { className: 'fm-upstream-subbar-empty' }, '本回合无工具调用'),
                          h(
                            'div',
                            { className: 'fm-upstream-diag-sec-title' },
                            `事件时间轴（${(activeRun.events || []).length}）`,
                          ),
                          h(
                            'pre',
                            { className: 'fm-upstream-diag-pre' },
                            (activeRun.events || [])
                              .map(
                                (ev) =>
                                  `+${ev.elapsedMs || 0}ms  ${ev.type}${ev.pendingInput ? ' ' + JSON.stringify(ev.pendingInput) : ''}`,
                              )
                              .join('\n') || '(无)',
                          ),
                        )
                      : h(
                          'div',
                          { className: 'fm-upstream-diag-code-wrap' },
                          h(
                            'div',
                            { className: 'fm-upstream-diag-code-bar' },
                            h('span', null, `模型原始输出（${activeRun.rawReplyChars || 0} 字符）`),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'fm-upstream-pill-btn',
                                onClick: () => copyText(activeRun.rawReplyText || ''),
                              },
                              '复制',
                            ),
                          ),
                          h('pre', { className: 'fm-upstream-diag-pre' }, activeRun.rawReplyText || '(空)'),
                        ),
            ),
          ),
        ),

        // Explicit confirmation overlay for Reset All
        confirmResetOpen
          ? h(
              'div',
              { className: 'fm-upstream-confirm-backdrop', 'data-upstream-reset-confirm': '1' },
              h(
                'div',
                { className: 'fm-upstream-confirm-card' },
                h('div', { className: 'fm-upstream-confirm-title' }, '🧹 确认执行「一键清零」？'),
                h(
                  'p',
                  { className: 'fm-upstream-confirm-desc' },
                  '此操作将彻底清空全部溯流历史证据墙（upstream.db）、永久销毁全部隐藏溯源 Agent 会话（不进回收站）并删除全部原型诊断日志（diagnostics.jsonl）。不会触碰你的任何工作区文件、普通 AI 会话、棱镜或面包机数据。',
                ),
                h(
                  'div',
                  { className: 'fm-upstream-confirm-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-upstream-act-btn',
                      disabled: resetting,
                      onClick: () => setConfirmResetOpen(false),
                    },
                    '取消',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-upstream-act-btn is-danger',
                      disabled: resetting,
                      'data-upstream-reset-confirm-go': '1',
                      onClick: executeReset,
                    },
                    resetting ? '正在清零…' : '确认彻底清零',
                  ),
                ),
              ),
            )
          : null,
      ),
    )
  }

  return { UpstreamDiagModal }
}

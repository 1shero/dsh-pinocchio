/**
 * Fantastical Anchored Directional Detail Popover (`src/supervisor/workspace-schedule-popover.js`).
 *
 * Stateless render helper (zero module-level mutable state):
 * - ~392px floating popover anchored near the selected calendar block without occluding it;
 * - NO top-right close `×` button (dismisses via Esc, click-away, grid scroll, or agenda focus switch);
 * - Directional caret pointing to source block (auto-hidden once dragged or centered);
 * - Classic 2-column aligned Fantastical metadata table;
 * - On-demand chaptering CTA (`为此会话划分章节`, hidden for Sidechat/Subagent, `allowTailCap` for archived);
 * - Per-turn timeline with `#N` auto-scroll highlight, `[定时]`/`[Webhook]` & `+N唤醒` tags,
 *   exact `定位此轮 ↗`, interactive touched-file chips (DSH-OS `openFile` preview + copy path +
 *   unified DSH-OS right-click menu), `引用`, and true `归档` / `取消归档`.
 */
import {
  SCHEDULE_PHASE_TYPES,
  formatDurationLabel,
  formatMinuteHHMM,
  resolveWsColorCss,
} from './workspace-schedule-model.js'
import { renderScheduleIcon } from './workspace-schedule-kit.js'

const PHASE_LABEL_MAP = Object.freeze(
  SCHEDULE_PHASE_TYPES.reduce((acc, item) => {
    acc[item.key] = item.label
    return acc
  }, {}),
)

function caretClassForSide(side) {
  if (side === 'right') return 'caret-left'
  if (side === 'left') return 'caret-right'
  if (side === 'bottom') return 'caret-top'
  if (side === 'top') return 'caret-bottom'
  return ''
}

function caretStyleForSide(side, caretPos) {
  const pos = `${Math.round(Number(caretPos) || 32)}px`
  if (side === 'right' || side === 'left') return { top: pos }
  if (side === 'bottom' || side === 'top') return { left: pos }
  return {}
}

function fileBaseName(fp) {
  const parts = String(fp || '').split(/[\\/]/)
  return parts[parts.length - 1] || fp
}

function resolveAbsFilePath(fp, workspacePath) {
  const raw = String(fp || '').trim()
  if (!raw) return ''
  if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/') || raw.startsWith('\\\\')) return raw
  const base = String(workspacePath || '').replace(/[\\/]+$/, '')
  if (!base) return raw
  const sep = base.includes('\\') ? '\\' : '/'
  return `${base}${sep}${raw.replace(/^[\\/]+/, '')}`
}

function formatTsHHMM(ts) {
  if (!ts || ts <= 0) return ''
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function renderSchedulePopover({
  h,
  block,
  workspace = null,
  pos,
  dragged,
  highlightMsgIndex = 0,
  popBodyRef = null,
  copiedFile = '',
  colorTheme = 'dark',
  detail,
  detailLoading,
  detailError,
  organizeJob,
  wsColorMap,
  onStartDrag,
  onOrganizePhases,
  onCancelOrganize,
  onJumpToTurn,
  onOpenPrimary,
  onAttachRef,
  onArchiveSession,
  onUnarchiveSession,
  onOpenFile,
  onCopyFilePath,
  onFileContextMenu,
}) {
  if (!block || !pos) return null

  const wsObj = workspace || { id: block.workspaceId, path: block.workspacePath, name: block.workspaceName }
  const wsCol = resolveWsColorCss(wsObj, wsColorMap, colorTheme)
  const phaseType = block.phaseType || 'none'
  const phaseLabel = PHASE_LABEL_MAP[phaseType] || '未划章'
  const phaseColorCss = `var(--fm-sched-ph-${phaseType})`

  const showCaret = !dragged && pos.side && pos.side !== 'center'
  const caretCls = showCaret ? caretClassForSide(pos.side) : ''

  const sessMeta = detail && detail.session ? detail.session : null
  const isArchived = sessMeta ? Boolean(sessMeta.archived) : Boolean(block.archived)
  const isSidechat = sessMeta ? Boolean(sessMeta.isSidechat) : Boolean(block.isSidechat)
  const isSubagent = sessMeta ? Boolean(sessMeta.isSubagent) : Boolean(block.isSubagent)
  const forkInfo = (sessMeta && sessMeta.forkInfo) || block.forkInfo || null
  const sharedForkCount = Math.max(
    0,
    Math.floor(Number(block.sharedForkCount) || 0),
    Math.floor(Number(sessMeta && sessMeta.sharedForkCount) || 0),
  )
  const phaseDetail = detail && detail.phase ? detail.phase : null

  // Use rich Host detail turns when loaded; fall back immediately to Stage 0 folded block messages
  const rawTurns =
    Array.isArray(detail && detail.turns) && detail.turns.length > 0
      ? detail.turns
      : Array.isArray(block.messages) && block.messages.length > 0
        ? block.messages.map((m) => ({
            index: m.index,
            turn: m.turn,
            endTurn: m.endTurn,
            turnSpan: m.turnSpan,
            seq: m.seq,
            startSeq: m.startSeq,
            endSeq: m.endSeq,
            startTs: m.startTs,
            endTs: m.endTs,
            triggerKind: m.triggerKind,
            isScheduled: m.isScheduled,
            isFallback: m.isFallback,
            foldedCount: m.foldedCount,
            foldedKinds: m.foldedKinds,
            userText: m.userPreview,
            replyPreview: m.replyPreview,
            files: m.files,
            isInFlight: m.isInFlight,
          }))
        : []

  const files =
    Array.isArray(detail && detail.files) && detail.files.length > 0
      ? detail.files
      : Array.isArray(block.files)
        ? block.files
        : []

  const canOrganize = !isSidechat && !isSubagent
  const isOrganizing = Boolean(organizeJob && organizeJob.status === 'running')

  const primaryLabel = isSidechat
    ? '打开顺便问浮窗'
    : isSubagent
      ? '在宿主中打开'
      : `直达原会话 #${block.firstTurn || 1} 轮`

  const badges = []
  if (phaseType !== 'none') {
    badges.push(
      h(
        'span',
        {
          key: 'ph',
          className: 'fm-sched-pop-badge',
          style: { color: phaseColorCss, borderColor: phaseColorCss },
        },
        phaseLabel,
      ),
    )
  }
  if (block.isLive) {
    badges.push(h('span', { key: 'live', className: 'fm-sched-pop-badge is-live' }, '进行中'))
  }
  if (isArchived) {
    badges.push(h('span', { key: 'arch', className: 'fm-sched-pop-badge' }, '已归档'))
  }
  if (isSidechat) {
    badges.push(h('span', { key: 'sc', className: 'fm-sched-pop-badge' }, '顺便问'))
  }
  if (isSubagent) {
    badges.push(h('span', { key: 'sub', className: 'fm-sched-pop-badge' }, '子智能体'))
  }
  if (block.isInternal) {
    badges.push(h('span', { key: 'int', className: 'fm-sched-pop-badge' }, '内部'))
  }
  if (sharedForkCount > 0) {
    badges.push(
      h(
        'span',
        {
          key: 'forks',
          className: 'fm-sched-pop-badge is-fork-share',
          title: `此段记录与另外 ${sharedForkCount} 个关联 fork 分支共享，划分或修改章节时将自动同步`,
        },
        `含 ${sharedForkCount} 个 fork 共享`,
      ),
    )
  }

  return h(
    'div',
    {
      key: block.id,
      className: `fm-sched-detail-pop${caretCls ? ` ${caretCls}` : ''}`,
      style: {
        left: `${Math.round(pos.left)}px`,
        top: `${Math.round(pos.top)}px`,
        transformOrigin: pos.origin || 'center center',
      },
      onClick: (ev) => ev && ev.stopPropagation && ev.stopPropagation(),
    },
    showCaret ? h('div', { className: 'fm-sched-pop-caret', style: caretStyleForSide(pos.side, pos.caretPos) }) : null,
    h(
      'div',
      { className: 'fm-sched-detail-pop-inner' },
      // Draggable header (NO close × button!)
      h(
        'div',
        { className: 'fm-sched-pop-head', onPointerDown: onStartDrag },
        h('div', { className: 'fm-sched-pop-grab' }),
        h(
          'div',
          { className: 'fm-sched-pop-head-main' },
          badges.length > 0 ? h('div', { className: 'fm-sched-pop-badges' }, badges) : null,
          h('div', { className: 'fm-sched-pop-title' }, block.title || block.sessionTitle || '未命名工作块'),
        ),
      ),
      // Scrollable body
      h(
        'div',
        { ref: popBodyRef, className: 'fm-sched-pop-body' },
        // Fantastical 2-column aligned metadata table
        h(
          'div',
          { className: 'fm-sched-kv-grid' },
          h('div', { className: 'fm-sched-kv-k' }, '时间'),
          h(
            'div',
            { className: 'fm-sched-kv-v fm-sched-mono' },
            `${block.date}  ${formatMinuteHHMM(block.startMin)}–${formatMinuteHHMM(block.endMin)} · ${formatDurationLabel(block.durationMin)}`,
          ),
          h('div', { className: 'fm-sched-kv-k' }, '工作区'),
          h(
            'div',
            { className: 'fm-sched-kv-v' },
            h('span', { className: 'fm-sched-kv-dot', style: { background: wsCol.barCss } }),
            h('span', { style: { color: wsCol.textCss, fontWeight: 600 } }, block.workspaceName),
          ),
          h('div', { className: 'fm-sched-kv-k' }, '会话'),
          h(
            'div',
            { className: 'fm-sched-kv-v' },
            `${block.sessionTitle || block.sessionId}（共 ${block.turnCount} 轮${block.partTotal > 1 ? ` · 第 ${block.partIdx}/${block.partTotal} 段` : ''}）`,
          ),
          forkInfo && forkInfo.parentSessionId ? h('div', { className: 'fm-sched-kv-k' }, '分叉自') : null,
          forkInfo && forkInfo.parentSessionId
            ? h('div', { className: 'fm-sched-kv-v' }, forkInfo.parentTitle || forkInfo.parentSessionId)
            : null,
          files.length > 0 || block.fileCount > 0 ? h('div', { className: 'fm-sched-kv-k' }, '改动文件') : null,
          files.length > 0 || block.fileCount > 0
            ? h('div', { className: 'fm-sched-kv-v' }, `${Math.max(files.length, block.fileCount || 0)} 个文件`)
            : null,
        ),
        // Phase recap OR on-demand chaptering CTA
        phaseDetail && phaseDetail.recap200
          ? h(
              'div',
              { className: 'fm-sched-pop-recap' },
              h('div', { className: 'fm-sched-pop-sec-title' }, '阶段复盘'),
              h('div', { className: 'fm-sched-pop-recap-text' }, phaseDetail.recap200),
            )
          : null,
        canOrganize
          ? h(
              'div',
              { className: 'fm-sched-pop-org-row' },
              h(
                'div',
                { className: 'fm-sched-pop-org-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-sched-btn fm-sched-btn-soft',
                    'data-fm-sched-action': 'organize-phases',
                    disabled: isOrganizing,
                    onClick: () => onOrganizePhases(block, detail),
                  },
                  renderScheduleIcon(h, 'spark', 12),
                  isOrganizing
                    ? (organizeJob && organizeJob.stageLabel) || '正在划分章节…'
                    : block.kind === 'phase'
                      ? '重新划分章节'
                      : '为此会话划分章节',
                ),
                isOrganizing && onCancelOrganize
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-sched-btn',
                        'data-fm-sched-action': 'cancel-organize',
                        disabled: Boolean(organizeJob && organizeJob.cancelling),
                        onClick: () => onCancelOrganize(block),
                      },
                      organizeJob && organizeJob.cancelling ? '停止中…' : '停止',
                    )
                  : null,
              ),
              organizeJob &&
                (organizeJob.status === 'done' || organizeJob.status === 'cancelled') &&
                organizeJob.message
                ? h('div', { className: 'fm-sched-pop-org-msg' }, organizeJob.message)
                : null,
              organizeJob && organizeJob.error
                ? h('div', { className: 'fm-sched-pop-org-err' }, organizeJob.error)
                : null,
            )
          : null,
        // Per-turn / folded user-message timeline
        h(
          'div',
          { className: 'fm-sched-pop-sec' },
          h(
            'div',
            { className: 'fm-sched-pop-sec-title' },
            `逐轮记录${rawTurns.length > 0 ? ` (${rawTurns.length})` : ''}`,
          ),
          detailLoading && rawTurns.length === 0
            ? h('div', { className: 'fm-sched-pop-loading' }, '正在加载逐轮详情…')
            : detailError && rawTurns.length === 0
              ? h('div', { className: 'fm-sched-pop-org-err' }, detailError)
              : rawTurns.length === 0
                ? h('div', { className: 'fm-sched-pop-loading' }, block.snippet || '暂无逐轮详情')
                : h(
                    'div',
                    { className: 'fm-sched-turn-list' },
                    rawTurns.map((t, idx) => {
                      const msgIdx = t.index || idx + 1
                      const isHl = highlightMsgIndex > 0 && msgIdx === highlightMsgIndex
                      const schedTag = t.isScheduled ? (t.triggerKind === 'webhook' ? '[Webhook]' : '[定时]') : ''
                      const timeStr = formatTsHHMM(t.startTs || t.ts)
                      return h(
                        'div',
                        {
                          key: `${msgIdx}-${t.seq}-${t.turn}`,
                          'data-fm-sched-turn-idx': String(msgIdx),
                          className: `fm-sched-turn-card${isHl ? ' is-highlighted' : ''}`,
                        },
                        h(
                          'div',
                          { className: 'fm-sched-turn-head' },
                          h(
                            'span',
                            { className: 'fm-sched-turn-head-left' },
                            h('span', { className: 'fm-sched-turn-num' }, `#${t.turn || msgIdx}`),
                            timeStr ? h('span', { className: 'fm-sched-turn-ts' }, timeStr) : null,
                            schedTag ? h('span', { className: 'fm-sched-msg-sched-tag' }, schedTag) : null,
                            t.foldedCount > 0
                              ? h(
                                  'span',
                                  {
                                    className: 'fm-sched-pop-badge',
                                    title: `已折叠 ${t.foldedCount} 次系统/子任务唤醒`,
                                  },
                                  `+${t.foldedCount}唤醒`,
                                )
                              : null,
                          ),
                          !isSidechat && !isSubagent
                            ? h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'fm-sched-turn-jump',
                                  'data-fm-sched-action': 'jump-turn',
                                  onClick: () => onJumpToTurn(block, t),
                                },
                                '定位此轮 ↗',
                              )
                            : null,
                        ),
                        t.userText ? h('div', { className: 'fm-sched-turn-user' }, t.userText) : null,
                        t.replyPreview ? h('div', { className: 'fm-sched-turn-reply' }, t.replyPreview) : null,
                      )
                    }),
                  ),
        ),
        // Interactive touched-files list (left-click DSH-OS preview + inline copy path + right-click unified menu)
        files.length > 0
          ? h(
              'div',
              { className: 'fm-sched-pop-sec' },
              h('div', { className: 'fm-sched-pop-sec-title' }, `涉及文件 (${files.length})`),
              h(
                'div',
                { className: 'fm-sched-file-chips' },
                files.slice(0, 24).map((fp) => {
                  const absPath = resolveAbsFilePath(fp, block.workspacePath)
                  const isCopied = copiedFile === fp
                  return h(
                    'div',
                    {
                      key: fp,
                      className: 'fm-sched-file-chip',
                      'data-fm-sched-file': fp,
                      onContextMenu: onFileContextMenu
                        ? (ev) => {
                            ev.preventDefault()
                            ev.stopPropagation()
                            onFileContextMenu(
                              ev,
                              { path: absPath, name: fileBaseName(fp) },
                              wsObj,
                              onAttachRef
                                ? () =>
                                    onAttachRef({
                                      kind: 'file',
                                      path: absPath,
                                      name: fileBaseName(fp),
                                      workspaceId: block.workspaceId,
                                      workspacePath: block.workspacePath,
                                      workspaceTitle: block.workspaceName,
                                    })
                                : null,
                            )
                          }
                        : undefined,
                    },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-sched-file-chip-main',
                        'data-fm-sched-action': 'open-file',
                        title: `${absPath}\n点击预览/打开，右键更多操作`,
                        onClick: () => {
                          if (typeof onOpenFile === 'function') onOpenFile(absPath)
                        },
                      },
                      renderScheduleIcon(h, 'file', 11),
                      h('span', null, fileBaseName(fp)),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-sched-file-chip-act',
                        'data-fm-sched-action': 'copy-file-path',
                        title: isCopied ? '已复制路径' : '复制路径',
                        'aria-label': isCopied ? '已复制路径' : '复制路径',
                        onClick: (ev) => {
                          if (ev && ev.stopPropagation) ev.stopPropagation()
                          if (typeof onCopyFilePath === 'function') onCopyFilePath(fp, absPath)
                        },
                      },
                      renderScheduleIcon(h, isCopied ? 'check' : 'copy', 11),
                    ),
                  )
                }),
              ),
            )
          : null,
      ),
      // Footer actions
      h(
        'div',
        { className: 'fm-sched-pop-foot' },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-sched-btn fm-sched-btn-primary',
            'data-fm-sched-action': 'open-primary',
            onClick: () => onOpenPrimary(block, detail),
          },
          renderScheduleIcon(h, 'jump', 12),
          primaryLabel,
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-sched-btn',
            'data-fm-sched-action': 'attach-ref',
            onClick: () => onAttachRef(block),
          },
          renderScheduleIcon(h, 'quote', 12),
          '引用',
        ),
        !isSubagent
          ? isArchived
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-sched-btn',
                  'data-fm-sched-action': 'unarchive-session',
                  onClick: () => onUnarchiveSession(block.sessionId),
                },
                renderScheduleIcon(h, 'archive', 12),
                '取消归档',
              )
            : h(
                'button',
                {
                  type: 'button',
                  className: 'fm-sched-btn',
                  'data-fm-sched-action': 'archive-session',
                  onClick: () => onArchiveSession(block.sessionId),
                },
                renderScheduleIcon(h, 'archive', 12),
                '归档',
              )
          : null,
      ),
    ),
  )
}

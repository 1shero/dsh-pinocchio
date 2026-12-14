/**
 * Fantastical Anchored Directional Detail Popover (`src/supervisor/workspace-schedule-popover.js`).
 *
 * Stateless render helper (zero module-level mutable state):
 * - ~392px floating popover anchored near the selected calendar block without occluding it;
 * - NO top-right close `×` button (dismisses via Esc, click-away, grid scroll, or agenda focus switch);
 * - Directional caret pointing to source block (auto-hidden once dragged or centered);
 * - Classic 2-column aligned Fantastical metadata table;
 * - On-demand chaptering CTA (`为此会话划分章节`, hidden for Sidechat/Subagent, `allowTailCap` for archived);
 * - Per-turn timeline with exact `定位此轮 ↗`, deduplicated files, `引用`, and true `归档` / `取消归档`.
 */
import {
  SCHEDULE_PHASE_TYPES,
  formatDurationLabel,
  formatMinuteHHMM,
  resolveWsSwatchKey,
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

export function renderSchedulePopover({
  h,
  block,
  pos,
  dragged,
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
}) {
  if (!block || !pos) return null

  const wsSwatch = resolveWsSwatchKey({ id: block.workspaceId, path: block.workspacePath }, wsColorMap)
  const wsColorCss = `var(--fm-sched-ws-${wsSwatch})`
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
  const turns = Array.isArray(detail && detail.turns) ? detail.turns : []
  const files = Array.isArray(detail && detail.files) ? detail.files : []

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
        { className: 'fm-sched-pop-body' },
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
            h('span', { className: 'fm-sched-kv-dot', style: { background: wsColorCss } }),
            h('span', { style: { color: wsColorCss, fontWeight: 600 } }, block.workspaceName),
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
        // Per-turn timeline
        h(
          'div',
          { className: 'fm-sched-pop-sec' },
          h('div', { className: 'fm-sched-pop-sec-title' }, '逐轮记录'),
          detailLoading
            ? h('div', { className: 'fm-sched-pop-loading' }, '正在加载逐轮详情…')
            : detailError
              ? h('div', { className: 'fm-sched-pop-org-err' }, detailError)
              : turns.length === 0
                ? h('div', { className: 'fm-sched-pop-loading' }, block.snippet || '暂无逐轮详情')
                : h(
                    'div',
                    { className: 'fm-sched-turn-list' },
                    turns.map((t) =>
                      h(
                        'div',
                        { key: `${t.seq}-${t.turn}`, className: 'fm-sched-turn-card' },
                        h(
                          'div',
                          { className: 'fm-sched-turn-head' },
                          h('span', { className: 'fm-sched-turn-num' }, `#${t.turn}`),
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
                      ),
                    ),
                  ),
        ),
        // Deduplicated files list
        files.length > 0
          ? h(
              'div',
              { className: 'fm-sched-pop-sec' },
              h('div', { className: 'fm-sched-pop-sec-title' }, `涉及文件 (${files.length})`),
              h(
                'div',
                { className: 'fm-sched-file-chips' },
                files.slice(0, 16).map((fp) => h('span', { key: fp, className: 'fm-sched-file-chip', title: fp }, fp)),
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

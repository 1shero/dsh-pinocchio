/**
 * Fantastical Mac-inspired Schedule Sidebar (`src/supervisor/workspace-schedule-sidebar.js`).
 *
 * Stateless render helper (zero module-level mutable state):
 * - Zero-gap Mini-Month with coral-red year, connected neutral range capsule, flat solid focus circle,
 *   hidden-weekday dimming, and filter-aligned workspace/phase pips;
 * - Scroll-linked Agenda List supporting dual granularity (`block` | `message`) with Hover-Swap labels;
 * - Full-height Filter Pane with monochrome sort icon, active-only default (`显示全部`),
 *   custom rounded color checkboxes, hoisted 16-swatch + `#RRGGBB` custom color picker + Reset,
 *   and collapsible Phase section;
 * - Floating bottom glass dock `[ 清单 | 筛选 ]` + companion `32×32` circular `[ 块 | 条 ]` button.
 */
import {
  SCHEDULE_PHASE_TYPES,
  SCHEDULE_WS_SWATCHES,
  computeDurationStats,
  formatAgendaDayLabel,
  formatDurationLabel,
  formatMinuteHHMM,
  formatShortMD,
  getMonthGridDates,
  getWeekdayOfIso,
  matchMessageSegment,
  normalizeCustomHexColor,
  resolveBlockLabelPair,
  resolveWsColorCss,
  resolveWsDefaultSwatch,
  sortScheduleWorkspaces,
} from './workspace-schedule-model.js'
import { animToggleClass, renderScheduleIcon, renderSwapLabel } from './workspace-schedule-kit.js'

const MINI_WEEKDAYS = Object.freeze([
  Object.freeze({ dow: 1, label: '一', isWeekend: false }),
  Object.freeze({ dow: 2, label: '二', isWeekend: false }),
  Object.freeze({ dow: 3, label: '三', isWeekend: false }),
  Object.freeze({ dow: 4, label: '四', isWeekend: false }),
  Object.freeze({ dow: 5, label: '五', isWeekend: false }),
  Object.freeze({ dow: 6, label: '六', isWeekend: true }),
  Object.freeze({ dow: 0, label: '日', isWeekend: true }),
])
const SORT_OPTIONS = Object.freeze([
  Object.freeze({ key: 'updatedAt', label: '最近活跃' }),
  Object.freeze({ key: 'createdAt', label: '创建时间' }),
  Object.freeze({ key: 'name', label: '名称' }),
])

function pipColorCss(pip, colorMode, wsById, wsColorMap, colorTheme) {
  if (colorMode === 'workspace') {
    const ws = wsById.get(pip.workspaceId) || { id: pip.workspaceId }
    return resolveWsColorCss(ws, wsColorMap, colorTheme).barCss
  }
  const pt = pip.phaseType || 'none'
  return `var(--fm-sched-ph-${pt})`
}

function itemBarCss(block, colorMode, wsById, wsColorMap, colorTheme) {
  if (colorMode === 'workspace') {
    const ws = wsById.get(block.workspaceId) || { id: block.workspaceId, path: block.workspacePath }
    return resolveWsColorCss(ws, wsColorMap, colorTheme).barCss
  }
  return `var(--fm-sched-ph-${block.phaseType || 'none'})`
}

export function renderScheduleSidebar({
  h,
  collapsed,
  colorTheme = 'dark',
  miniYear,
  miniMonth,
  miniAnim,
  todayIso,
  focusedDate,
  visibleDates,
  monthPips,
  agendaDates,
  agendaBlocksByDate,
  selectedBlockId,
  selectedMsgIndex = 0,
  query = '',
  workspaces,
  activeWorkspaceIds,
  wsDurationById,
  phaseCountsByType,
  visibleWorkspaces,
  visiblePhases,
  scheduleUi,
  sortOpen,
  swatchOpenFor,
  swatchAnchorTop,
  swatchHexDraft = '',
  swatchHexInvalid = false,
  swatchHexInputRef = null,
  agendaScrollRef,
  dockSegRef,
  dockThumbRef,
  onMiniPrev,
  onMiniNext,
  onSelectMiniDate,
  onAgendaScroll,
  onSelectAgendaBlock,
  onSetSideTab,
  onToggleAgendaGranularity,
  onToggleWsSection,
  onTogglePhaseSection,
  onToggleSortOpen,
  onSelectSort,
  onToggleWsShowAll,
  onToggleAllWorkspaces,
  onToggleWorkspace,
  onSoloWorkspace,
  onToggleSwatchFor,
  onPickWorkspaceSwatch,
  onResetWorkspaceSwatch,
  onSwatchHexDraftChange,
  onSwatchHexDraftBlur,
  onSwatchHexDraftEnter,
  onTogglePhaseType,
}) {
  const wsById = new Map((Array.isArray(workspaces) ? workspaces : []).map((w) => [w.id, w]))
  const visibleDateSet = new Set(Array.isArray(visibleDates) ? visibleDates : [])
  const gridCells = getMonthGridDates(miniYear, miniMonth)
  const colorMode = scheduleUi.colorMode || 'workspace'
  const wsColorMap = scheduleUi.wsColorMap || {}
  const sideTab = scheduleUi.sideTab || 'agenda'
  const granularity = scheduleUi.agendaGranularity === 'message' ? 'message' : 'block'
  const blockLabelMode = scheduleUi.blockLabelMode === 'workspace' ? 'workspace' : 'session'
  const trimmedQuery = String(query || '').trim()
  const hiddenDowSet = new Set(
    scheduleUi.span === 'week' && Array.isArray(scheduleUi.hiddenWeekdays) ? scheduleUi.hiddenWeekdays : [],
  )

  // Mini-month section (zero bottom gap, zero horizontal divider)
  const miniDays = gridCells.map((cell, idx) => {
    const inRange = visibleDateSet.has(cell.iso)
    const prevIn = idx > 0 && idx % 7 !== 0 && visibleDateSet.has(gridCells[idx - 1].iso)
    const nextIn = idx < gridCells.length - 1 && idx % 7 !== 6 && visibleDateSet.has(gridCells[idx + 1].iso)
    const rangeStart = inRange && !prevIn
    const rangeEnd = inRange && !nextIn
    const isFocused = cell.iso === focusedDate
    const isToday = cell.iso === todayIso
    const isHiddenDow = hiddenDowSet.has(getWeekdayOfIso(cell.iso))

    const rawPips = Array.isArray(monthPips && monthPips[cell.iso]) ? monthPips[cell.iso] : []
    const filteredPips = rawPips.filter((p) => {
      if (
        visibleWorkspaces &&
        Object.hasOwn(visibleWorkspaces, p.workspaceId) &&
        visibleWorkspaces[p.workspaceId] === false
      ) {
        return false
      }
      const pt = p.phaseType || 'none'
      if (visiblePhases && Object.hasOwn(visiblePhases, pt) && visiblePhases[pt] === false) return false
      return true
    })
    const seenColors = new Set()
    const pipDots = []
    for (const p of filteredPips) {
      const col = pipColorCss(p, colorMode, wsById, wsColorMap, colorTheme)
      if (seenColors.has(col)) continue
      seenColors.add(col)
      pipDots.push(h('span', { key: col, className: 'fm-sched-mini-pip', style: { background: col } }))
      if (pipDots.length >= 3) break
    }

    const cls = ['fm-sched-mini-day']
    if (!cell.inMonth) cls.push('is-out')
    if (isHiddenDow) cls.push('is-hidden-dow')
    if (inRange) cls.push('is-in-range')
    if (rangeStart && rangeEnd) cls.push('range-solo')
    else if (rangeStart) cls.push('range-start')
    else if (rangeEnd) cls.push('range-end')
    if (isFocused) cls.push('is-focused')
    if (isToday) cls.push('is-today')

    return h(
      'button',
      {
        key: cell.iso,
        type: 'button',
        className: cls.join(' '),
        'data-fm-sched-mini-date': cell.iso,
        onClick: () => onSelectMiniDate(cell.iso),
      },
      h('span', { className: 'fm-sched-mini-num' }, String(cell.day)),
      h('span', { className: 'fm-sched-mini-pips' }, pipDots),
    )
  })

  const miniAnimCls = animToggleClass('is-mini', miniAnim)

  const miniSection = h(
    'div',
    { className: 'fm-sched-mini' },
    h(
      'div',
      { className: 'fm-sched-mini-head' },
      h(
        'div',
        { className: `fm-sched-mini-month${miniAnimCls ? ` ${miniAnimCls}` : ''}` },
        h('span', null, `${miniMonth + 1}月`),
        h('span', { className: 'fm-sched-mini-year' }, String(miniYear)),
      ),
      h(
        'div',
        { className: 'fm-sched-mini-nav' },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-sched-mini-nav-btn',
            'data-fm-sched-action': 'mini-prev',
            title: '上个月',
            'aria-label': '上个月',
            onClick: onMiniPrev,
          },
          renderScheduleIcon(h, 'prev', 13),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-sched-mini-nav-btn',
            'data-fm-sched-action': 'mini-next',
            title: '下个月',
            'aria-label': '下个月',
            onClick: onMiniNext,
          },
          renderScheduleIcon(h, 'next', 13),
        ),
      ),
    ),
    h(
      'div',
      { className: `fm-sched-mini-grid${miniAnimCls ? ` ${miniAnimCls}` : ''}` },
      MINI_WEEKDAYS.map((wd) => {
        const cls = ['fm-sched-mini-wd']
        if (wd.isWeekend) cls.push('is-wknd')
        if (hiddenDowSet.has(wd.dow)) cls.push('is-hidden-dow')
        return h('div', { key: wd.label, className: cls.join(' ') }, wd.label)
      }),
      miniDays,
    ),
  )

  const renderAgendaItem = (b, msg = null, isMatch = false) => {
    const ws = wsById.get(b.workspaceId) || { id: b.workspaceId, path: b.workspacePath }
    const wsCol = resolveWsColorCss(ws, wsColorMap, colorTheme)
    const barColor = itemBarCss(b, colorMode, wsById, wsColorMap, colorTheme)
    const isMsgMode = Boolean(msg)
    const itemKey = isMsgMode ? `${b.id}#${msg.index}` : b.id
    const isSelected = isMsgMode ? b.id === selectedBlockId && selectedMsgIndex === msg.index : b.id === selectedBlockId
    const showLive = isMsgMode ? Boolean(msg.isInFlight) : Boolean(b.isLive)
    const timeLabel = isMsgMode
      ? formatMinuteHHMM(msg.startMin)
      : `${formatMinuteHHMM(b.startMin)}–${formatMinuteHHMM(b.endMin)}`
    const title = isMsgMode ? msg.userPreview || b.title : b.title
    const schedTag = isMsgMode && msg.isScheduled ? (msg.triggerKind === 'webhook' ? '[Webhook]' : '[定时]') : ''
    const msgCnt = b.messageCount || (Array.isArray(b.messages) ? b.messages.length : 0)

    const cls = ['fm-sched-agenda-item']
    if (isSelected) cls.push('is-selected')
    if (isMatch) cls.push('is-match')

    return h(
      'div',
      {
        key: itemKey,
        className: cls.join(' '),
        style: { '--fm-sched-ag-bar': barColor },
        'data-fm-sched-agenda-id': b.id,
        'data-fm-sched-agenda-msg': isMsgMode ? String(msg.index) : undefined,
        onClick: (ev) => {
          if (ev && ev.stopPropagation) ev.stopPropagation()
          onSelectAgendaBlock(b, ev, isMsgMode ? msg.index : 0)
        },
      },
      h(
        'div',
        { className: 'fm-sched-agenda-item-top' },
        h(
          'span',
          { className: 'fm-sched-agenda-item-left' },
          h(
            'span',
            { className: 'fm-sched-agenda-item-time' },
            showLive ? h('span', { className: 'fm-sched-live-dot' }) : null,
            timeLabel,
          ),
          !isMsgMode && msgCnt > 1 ? h('span', { className: 'fm-sched-agenda-count-tag' }, `${msgCnt}条`) : null,
          schedTag ? h('span', { className: 'fm-sched-agenda-trigger-tag' }, schedTag) : null,
        ),
        renderSwapLabel(h, resolveBlockLabelPair(b, blockLabelMode), 'fm-sched-agenda-item-ws', {
          color: wsCol.textCss,
        }),
      ),
      h('div', { className: 'fm-sched-agenda-item-title' }, title),
    )
  }

  // Middle body: Agenda List OR Filter Pane
  let bodyContent = null
  if (sideTab === 'agenda') {
    const groups = (Array.isArray(agendaDates) ? agendaDates : []).map((iso) => {
      const dayBlocks = agendaBlocksByDate.get(iso) || []
      const dayStats = computeDurationStats(dayBlocks)
      const isToday = iso === todayIso
      const isFocused = iso === focusedDate
      const groupCls = ['fm-sched-agenda-day']
      if (isToday) groupCls.push('is-today')
      if (isFocused) groupCls.push('is-focused')

      let items = []
      if (granularity === 'message') {
        const flatRows = []
        for (const blk of dayBlocks) {
          const msgs = Array.isArray(blk.messages) && blk.messages.length > 0 ? blk.messages : []
          if (msgs.length === 0) {
            flatRows.push({
              block: blk,
              msg: {
                index: 1,
                seq: blk.firstSeq || blk.startSeq || 0,
                startMin: blk.startMin,
                userPreview: blk.title,
                isScheduled: false,
                isInFlight: blk.isLive,
              },
              isMatch: Boolean(trimmedQuery),
            })
            continue
          }
          const matchedMsgs = trimmedQuery ? msgs.filter((m) => matchMessageSegment(m, trimmedQuery)) : msgs
          const listToRender = matchedMsgs.length > 0 ? matchedMsgs : msgs
          for (const m of listToRender) {
            flatRows.push({
              block: blk,
              msg: m,
              isMatch: Boolean(trimmedQuery && matchMessageSegment(m, trimmedQuery)),
            })
          }
        }
        flatRows.sort(
          (a, b) => a.msg.startMin - b.msg.startMin || (a.msg.seq || 0) - (b.msg.seq || 0) || a.msg.index - b.msg.index,
        )
        items = flatRows.map((row) => renderAgendaItem(row.block, row.msg, row.isMatch))
      } else {
        items = dayBlocks.map((b) => renderAgendaItem(b))
      }

      return h(
        'div',
        { key: iso, className: groupCls.join(' '), 'data-fm-sched-date': iso },
        h(
          'div',
          { className: 'fm-sched-agenda-head' },
          h(
            'div',
            { className: 'fm-sched-agenda-title' },
            h('span', { className: 'fm-sched-agenda-main' }, formatAgendaDayLabel(iso, todayIso)),
            h('span', { className: 'fm-sched-agenda-sub' }, formatShortMD(iso)),
          ),
          h(
            'span',
            { className: 'fm-sched-agenda-dur' },
            dayStats.netMinutes > 0 ? formatDurationLabel(dayStats.netMinutes) : '—',
          ),
        ),
        items.length === 0
          ? h('div', { className: 'fm-sched-agenda-empty' }, trimmedQuery ? '无匹配记录' : '无记录')
          : items,
      )
    })

    bodyContent = h(
      'div',
      {
        key: 'pane-agenda',
        ref: agendaScrollRef,
        className: 'fm-sched-agenda-scroll fm-sched-pane-enter',
        onScroll: onAgendaScroll,
      },
      groups,
    )
  } else {
    const sortedWs = sortScheduleWorkspaces(workspaces || [], scheduleUi.wsSortKey, scheduleUi.wsSortDir)
    const shownWs = scheduleUi.wsShowAll ? sortedWs : sortedWs.filter((w) => activeWorkspaceIds.has(w.id))
    const allChecked =
      shownWs.length > 0 &&
      shownWs.every(
        (w) => !visibleWorkspaces || !Object.hasOwn(visibleWorkspaces, w.id) || visibleWorkspaces[w.id] !== false,
      )

    const wsRows =
      shownWs.length === 0
        ? h(
            'div',
            { className: 'fm-sched-ws-empty' },
            h('span', null, '当前显示窗口暂无工作区记录'),
            !scheduleUi.wsShowAll && sortedWs.length > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-sched-side-micro-btn',
                    onClick: onToggleWsShowAll,
                  },
                  `显示全部 (${sortedWs.length})`,
                )
              : null,
          )
        : shownWs.map((w) => {
            const wsCol = resolveWsColorCss(w, wsColorMap, colorTheme)
            const checked =
              !visibleWorkspaces || !Object.hasOwn(visibleWorkspaces, w.id) || visibleWorkspaces[w.id] !== false
            const durMin = wsDurationById.get(w.id) || 0

            return h(
              'div',
              {
                key: w.id,
                className: `fm-sched-ws-row${checked ? '' : ' is-unchecked'}`,
                'data-fm-sched-ws-id': w.id,
              },
              h(
                'button',
                {
                  type: 'button',
                  className: `fm-sched-check${checked ? ' is-checked' : ''}`,
                  style: { '--fm-sched-chk': wsCol.barCss },
                  'aria-checked': String(checked),
                  role: 'checkbox',
                  onClick: () => onToggleWorkspace(w.id),
                },
                checked ? renderScheduleIcon(h, 'check', 9) : null,
              ),
              h('button', {
                type: 'button',
                className: 'fm-sched-swatch-dot',
                style: { background: wsCol.barCss },
                title: '自定义工作区颜色',
                'data-fm-sched-action': 'ws-swatch',
                onClick: (ev) => {
                  if (ev && ev.stopPropagation) ev.stopPropagation()
                  onToggleSwatchFor(w.id, ev)
                },
              }),
              h(
                'span',
                {
                  className: 'fm-sched-ws-name',
                  title: w.path || w.name,
                  onClick: () => onToggleWorkspace(w.id),
                },
                w.name,
              ),
              h('span', { className: 'fm-sched-ws-dur' }, durMin > 0 ? formatDurationLabel(durMin) : ''),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-sched-ws-solo',
                  'data-fm-sched-action': 'ws-solo',
                  onClick: (ev) => {
                    if (ev && ev.stopPropagation) ev.stopPropagation()
                    onSoloWorkspace(w)
                  },
                },
                '仅看',
              ),
            )
          })

    bodyContent = h(
      'div',
      { key: 'pane-filter', className: 'fm-sched-filter-pane fm-sched-pane-enter' },
      // Workspaces Section
      h(
        'div',
        { className: `fm-sched-sec fm-sched-ws-sec${scheduleUi.wsSectionCollapsed ? '' : ' is-open'}` },
        h(
          'div',
          { className: 'fm-sched-sec-head' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-sched-sec-toggle',
              onClick: onToggleWsSection,
            },
            h('span', { className: `fm-sched-sec-chev${scheduleUi.wsSectionCollapsed ? ' is-closed' : ''}` }, '▾'),
            h('span', null, '工作区'),
            h('span', { className: 'fm-sched-sec-count' }, `${shownWs.length}/${sortedWs.length}`),
          ),
          h(
            'div',
            { className: 'fm-sched-head-acts' },
            h(
              'div',
              { className: 'fm-sched-pop-anchor' },
              h(
                'button',
                {
                  type: 'button',
                  className: `fm-sched-side-icon-btn${sortOpen ? ' on' : ''}`,
                  'aria-label': '排序工作区',
                  title: '排序工作区',
                  'data-fm-sched-action': 'ws-sort',
                  onClick: (ev) => {
                    if (ev && ev.stopPropagation) ev.stopPropagation()
                    onToggleSortOpen()
                  },
                },
                renderScheduleIcon(h, 'sort', 12),
              ),
              sortOpen
                ? h(
                    'div',
                    {
                      className: 'fm-sched-sort-pop',
                      onClick: (ev) => ev && ev.stopPropagation && ev.stopPropagation(),
                    },
                    SORT_OPTIONS.map((opt) => {
                      const active = scheduleUi.wsSortKey === opt.key
                      return h(
                        'button',
                        {
                          key: opt.key,
                          type: 'button',
                          className: `fm-sched-sort-opt${active ? ' on' : ''}`,
                          onClick: () => onSelectSort(opt.key),
                        },
                        h('span', null, opt.label),
                        active ? h('span', null, scheduleUi.wsSortDir === 'asc' ? '↑' : '↓') : null,
                      )
                    }),
                  )
                : null,
            ),
            h(
              'button',
              {
                type: 'button',
                className: `fm-sched-side-micro-btn${scheduleUi.wsShowAll ? ' on' : ''}`,
                'data-fm-sched-action': 'ws-show-all',
                onClick: onToggleWsShowAll,
              },
              scheduleUi.wsShowAll ? '仅看当前' : '显示全部',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-sched-side-link-btn',
                onClick: () => onToggleAllWorkspaces(!allChecked, shownWs),
              },
              allChecked ? '全不选' : '全选',
            ),
          ),
        ),
        scheduleUi.wsSectionCollapsed ? null : h('div', { className: 'fm-sched-ws-scroll' }, wsRows),
      ),
      // Phase Section
      h(
        'div',
        { className: 'fm-sched-sec fm-sched-phase-sec' },
        h(
          'div',
          { className: 'fm-sched-sec-head' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-sched-sec-toggle',
              onClick: onTogglePhaseSection,
            },
            h('span', { className: `fm-sched-sec-chev${scheduleUi.phaseSectionCollapsed ? ' is-closed' : ''}` }, '▾'),
            h('span', null, '阶段类型'),
          ),
        ),
        scheduleUi.phaseSectionCollapsed
          ? null
          : h(
              'div',
              { className: 'fm-sched-phase-list' },
              SCHEDULE_PHASE_TYPES.map((pt) => {
                const checked =
                  !visiblePhases || !Object.hasOwn(visiblePhases, pt.key) || visiblePhases[pt.key] !== false
                const count = phaseCountsByType.get(pt.key) || 0
                return h(
                  'div',
                  {
                    key: pt.key,
                    className: `fm-sched-phase-row${checked ? '' : ' is-unchecked'}`,
                    onClick: () => onTogglePhaseType(pt.key),
                  },
                  h(
                    'span',
                    {
                      className: `fm-sched-check${checked ? ' is-checked' : ''}`,
                      style: { '--fm-sched-chk': `var(${pt.colorVar})` },
                    },
                    checked ? renderScheduleIcon(h, 'check', 9) : null,
                  ),
                  h('span', { className: 'fm-sched-ws-name' }, pt.label),
                  h('span', { className: 'fm-sched-ws-dur' }, count > 0 ? String(count) : ''),
                )
              }),
            ),
      ),
    )
  }

  // Floating bottom glass dock [ 清单 | 筛选 ] + companion circular granularity toggle
  const dock = h(
    'div',
    { className: 'fm-sched-dock-wrap' },
    h(
      'div',
      { ref: dockSegRef, className: 'fm-sched-dock' },
      h('span', { ref: dockThumbRef, className: 'fm-sched-seg-thumb', 'aria-hidden': 'true' }),
      h(
        'button',
        {
          type: 'button',
          className: sideTab === 'agenda' ? 'on' : '',
          'data-fm-sched-side-tab': 'agenda',
          onClick: () => onSetSideTab('agenda'),
        },
        renderScheduleIcon(h, 'list', 12),
        h('span', null, '清单'),
      ),
      h(
        'button',
        {
          type: 'button',
          className: sideTab === 'filter' ? 'on' : '',
          'data-fm-sched-side-tab': 'filter',
          onClick: () => onSetSideTab('filter'),
        },
        renderScheduleIcon(h, 'filter', 12),
        h('span', null, '筛选'),
      ),
    ),
    sideTab === 'agenda' && typeof onToggleAgendaGranularity === 'function'
      ? h(
          'button',
          {
            type: 'button',
            className: `fm-sched-gran-btn${granularity === 'message' ? ' is-msg' : ''}`,
            'data-fm-sched-action': 'toggle-agenda-granularity',
            title: granularity === 'block' ? '切换到逐条消息清单' : '切换到按时间块清单',
            'aria-label': granularity === 'block' ? '切换到逐条消息清单' : '切换到按时间块清单',
            'aria-pressed': String(granularity === 'message'),
            onClick: (ev) => {
              if (ev && ev.stopPropagation) ev.stopPropagation()
              onToggleAgendaGranularity()
            },
          },
          renderScheduleIcon(h, granularity === 'message' ? 'messages' : 'blocks', 14),
        )
      : null,
  )

  // Hoisted 16-swatch + custom hex color picker outside `.fm-sched-ws-scroll` so bottom rows never clip
  const swatchTargetWs = swatchOpenFor ? wsById.get(swatchOpenFor) || null : null
  const swatchResolved = swatchTargetWs ? resolveWsColorCss(swatchTargetWs, wsColorMap, colorTheme) : null
  const swatchDefaultKey = swatchTargetWs ? resolveWsDefaultSwatch(swatchTargetWs) : 'teal'
  const hoistedSwatchPop =
    swatchTargetWs && swatchResolved
      ? h(
          'div',
          {
            className: 'fm-sched-swatch-pop',
            style: { top: `${Math.max(8, Math.round(Number(swatchAnchorTop) || 260))}px`, left: '26px' },
            onClick: (ev) => ev && ev.stopPropagation && ev.stopPropagation(),
          },
          h(
            'div',
            { className: 'fm-sched-swatch-grid' },
            SCHEDULE_WS_SWATCHES.map((sw) => {
              const isActive = !swatchResolved.isCustom && sw.key === swatchResolved.value
              return h(
                'button',
                {
                  key: sw.key,
                  type: 'button',
                  className: `fm-sched-swatch-opt${isActive ? ' on' : ''}`,
                  style: { background: `var(${sw.cssVar})` },
                  title: sw.label,
                  onClick: () => onPickWorkspaceSwatch(swatchTargetWs.id, sw.key),
                },
                isActive ? renderScheduleIcon(h, 'check', 10) : null,
              )
            }),
          ),
          h('div', { className: 'fm-sched-swatch-sep' }),
          h(
            'div',
            { className: 'fm-sched-swatch-custom-row' },
            h(
              'label',
              {
                className: `fm-sched-swatch-native-wrap${swatchResolved.isCustom ? ' is-custom' : ''}`,
                style: { background: swatchResolved.barCss },
                title: '自定义颜色',
              },
              h('input', {
                type: 'color',
                className: 'fm-sched-swatch-native-input',
                'aria-label': '自定义颜色',
                value: swatchResolved.hexPreview,
                onChange: (ev) => {
                  const hex = normalizeCustomHexColor(ev.target.value)
                  if (hex) {
                    if (typeof onSwatchHexDraftChange === 'function') onSwatchHexDraftChange(hex, false)
                    onPickWorkspaceSwatch(swatchTargetWs.id, hex, { keepOpen: true })
                  }
                },
              }),
            ),
            h('input', {
              ref: swatchHexInputRef,
              type: 'text',
              className: `fm-sched-swatch-hex-input${swatchHexInvalid ? ' is-invalid' : ''}`,
              'aria-label': '十六进制颜色值',
              maxLength: 12,
              spellCheck: false,
              placeholder: '#5da89a',
              value: swatchHexDraft,
              onChange: (ev) => {
                const next = ev.target.value
                if (typeof onSwatchHexDraftChange === 'function') onSwatchHexDraftChange(next, false)
                const raw = next.trim()
                if (/^#?[0-9a-fA-F]{6}$/.test(raw)) {
                  const hex = normalizeCustomHexColor(raw)
                  if (hex && hex !== swatchResolved.hexPreview) {
                    onPickWorkspaceSwatch(swatchTargetWs.id, hex, { keepOpen: true })
                  }
                }
              },
              onBlur: () => {
                if (typeof onSwatchHexDraftBlur === 'function') {
                  onSwatchHexDraftBlur(swatchTargetWs.id, swatchResolved.hexPreview)
                }
              },
              onKeyDown: (ev) => {
                if (ev.key === 'Enter') {
                  ev.preventDefault()
                  if (typeof onSwatchHexDraftEnter === 'function') {
                    onSwatchHexDraftEnter(swatchTargetWs.id, swatchResolved.hexPreview)
                  }
                }
              },
            }),
          ),
          h(
            'div',
            { className: 'fm-sched-swatch-foot' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-sched-swatch-reset',
                disabled: !swatchResolved.isOverridden,
                onClick: () =>
                  typeof onResetWorkspaceSwatch === 'function' && onResetWorkspaceSwatch(swatchTargetWs.id),
              },
              h('span', {
                className: 'fm-sched-swatch-reset-dot',
                style: { background: `var(--fm-sched-ws-${swatchDefaultKey})` },
              }),
              h('span', null, '恢复默认颜色'),
            ),
          ),
        )
      : null

  return h(
    'aside',
    { className: `fm-sched-side${collapsed ? ' is-collapsed' : ''}` },
    h(
      'div',
      { className: 'fm-sched-side-inner' },
      miniSection,
      h('div', { className: 'fm-sched-side-body' }, bodyContent, dock),
      hoistedSwatchPop,
    ),
  )
}

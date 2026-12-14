/**
 * Fantastical Mac-inspired Schedule Sidebar (`src/supervisor/workspace-schedule-sidebar.js`).
 *
 * Stateless render helper (zero module-level mutable state):
 * - Zero-gap Mini-Month with coral-red year, connected range capsule, flat solid focus circle & colored pips;
 * - Scroll-linked Agenda List with hidden scrollbar, flush opaque sticky date headers & compact left-bar rows;
 * - Full-height Filter Pane with monochrome sort icon, active-only default (`显示全部` toggle),
 *   custom rounded color checkboxes, 8-swatch circular picker & collapsible Phase section;
 * - Floating bottom glass dock `[ 清单 | 筛选 ]` with active-filter indicator dot.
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
  resolveWsSwatchKey,
  sortScheduleWorkspaces,
} from './workspace-schedule-model.js'

const MINI_WEEKDAYS = Object.freeze(['一', '二', '三', '四', '五', '六', '日'])
const SORT_OPTIONS = Object.freeze([
  Object.freeze({ key: 'updatedAt', label: '最近活跃' }),
  Object.freeze({ key: 'createdAt', label: '创建时间' }),
  Object.freeze({ key: 'name', label: '名称' }),
])

function renderCheckIcon(h) {
  return h(
    'svg',
    { width: 9, height: 9, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true' },
    h('path', {
      d: 'M2.2 6.3L4.8 8.9L9.8 3.2',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

function renderSortIcon(h) {
  return h(
    'svg',
    { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('path', {
      d: 'M3 4.5h10M5 8h6M7 11.5h2',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
    }),
  )
}

function pipColorCss(pip, colorMode, wsById, wsColorMap) {
  if (colorMode === 'workspace') {
    const ws = wsById.get(pip.workspaceId)
    const sw = resolveWsSwatchKey(ws || { id: pip.workspaceId }, wsColorMap)
    return `var(--fm-sched-ws-${sw})`
  }
  const pt = pip.phaseType || 'none'
  return `var(--fm-sched-ph-${pt})`
}

function itemBarCss(block, colorMode, wsById, wsColorMap) {
  if (colorMode === 'workspace') {
    const ws = wsById.get(block.workspaceId) || { id: block.workspaceId, path: block.workspacePath }
    return `var(--fm-sched-ws-${resolveWsSwatchKey(ws, wsColorMap)})`
  }
  return `var(--fm-sched-ph-${block.phaseType || 'none'})`
}

export function renderScheduleSidebar({
  h,
  collapsed,
  miniYear,
  miniMonth,
  todayIso,
  focusedDate,
  visibleDates,
  monthPips,
  agendaDates,
  agendaBlocksByDate,
  selectedBlockId,
  workspaces,
  activeWorkspaceIds,
  wsDurationById,
  phaseCountsByType,
  visibleWorkspaces,
  visiblePhases,
  hasActiveFilters,
  scheduleUi,
  sortOpen,
  swatchOpenFor,
  swatchAnchorTop,
  agendaScrollRef,
  onMiniPrev,
  onMiniNext,
  onSelectMiniDate,
  onAgendaScroll,
  onSelectAgendaBlock,
  onSetSideTab,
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
  onTogglePhaseType,
}) {
  const wsById = new Map((Array.isArray(workspaces) ? workspaces : []).map((w) => [w.id, w]))
  const visibleDateSet = new Set(Array.isArray(visibleDates) ? visibleDates : [])
  const gridCells = getMonthGridDates(miniYear, miniMonth)
  const colorMode = scheduleUi.colorMode || 'phase'
  const wsColorMap = scheduleUi.wsColorMap || {}
  const sideTab = scheduleUi.sideTab || 'agenda'

  // Mini-month section (zero bottom gap, zero horizontal divider)
  const miniDays = gridCells.map((cell, idx) => {
    const inRange = visibleDateSet.has(cell.iso)
    const prevIn = idx > 0 && idx % 7 !== 0 && visibleDateSet.has(gridCells[idx - 1].iso)
    const nextIn = idx < gridCells.length - 1 && idx % 7 !== 6 && visibleDateSet.has(gridCells[idx + 1].iso)
    const rangeStart = inRange && !prevIn
    const rangeEnd = inRange && !nextIn
    const isFocused = cell.iso === focusedDate
    const isToday = cell.iso === todayIso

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
      const col = pipColorCss(p, colorMode, wsById, wsColorMap)
      if (seenColors.has(col)) continue
      seenColors.add(col)
      pipDots.push(h('span', { key: col, className: 'fm-sched-mini-pip', style: { background: col } }))
      if (pipDots.length >= 3) break
    }

    const cls = ['fm-sched-mini-day']
    if (!cell.inMonth) cls.push('is-out')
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

  const miniSection = h(
    'div',
    { className: 'fm-sched-mini' },
    h(
      'div',
      { className: 'fm-sched-mini-head' },
      h(
        'div',
        { className: 'fm-sched-mini-month' },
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
            className: 'fm-sched-side-icon-btn',
            'data-fm-sched-action': 'mini-prev',
            'aria-label': '上个月',
            onClick: onMiniPrev,
          },
          '‹',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-sched-side-icon-btn',
            'data-fm-sched-action': 'mini-next',
            'aria-label': '下个月',
            onClick: onMiniNext,
          },
          '›',
        ),
      ),
    ),
    h(
      'div',
      { className: 'fm-sched-mini-grid' },
      MINI_WEEKDAYS.map((wd) => h('div', { key: wd, className: 'fm-sched-mini-wd' }, wd)),
      miniDays,
    ),
  )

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
        dayBlocks.length === 0
          ? h('div', { className: 'fm-sched-agenda-empty' }, '无记录')
          : dayBlocks.map((b) => {
              const ws = wsById.get(b.workspaceId) || { id: b.workspaceId, path: b.workspacePath }
              const wsColor = `var(--fm-sched-ws-${resolveWsSwatchKey(ws, wsColorMap)})`
              const barColor = itemBarCss(b, colorMode, wsById, wsColorMap)
              return h(
                'div',
                {
                  key: b.id,
                  className: `fm-sched-agenda-item${b.id === selectedBlockId ? ' is-selected' : ''}`,
                  style: { '--fm-sched-ag-bar': barColor },
                  'data-fm-sched-agenda-id': b.id,
                  onClick: (ev) => {
                    if (ev && ev.stopPropagation) ev.stopPropagation()
                    onSelectAgendaBlock(b, ev)
                  },
                },
                h(
                  'div',
                  { className: 'fm-sched-agenda-item-top' },
                  h(
                    'span',
                    { className: 'fm-sched-agenda-item-time' },
                    b.isLive ? h('span', { className: 'fm-sched-live-dot' }) : null,
                    `${formatMinuteHHMM(b.startMin)}–${formatMinuteHHMM(b.endMin)}`,
                  ),
                  h('span', { className: 'fm-sched-agenda-item-ws', style: { color: wsColor } }, b.workspaceName),
                ),
                h('div', { className: 'fm-sched-agenda-item-title' }, b.title),
              )
            }),
      )
    })

    bodyContent = h(
      'div',
      {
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
            const swatchKey = resolveWsSwatchKey(w, wsColorMap)
            const colorCss = `var(--fm-sched-ws-${swatchKey})`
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
                  style: { '--fm-sched-chk': colorCss },
                  'aria-checked': String(checked),
                  role: 'checkbox',
                  onClick: () => onToggleWorkspace(w.id),
                },
                checked ? renderCheckIcon(h) : null,
              ),
              h('button', {
                type: 'button',
                className: 'fm-sched-swatch-dot',
                style: { background: colorCss },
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
      { className: 'fm-sched-filter-pane fm-sched-pane-enter' },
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
                renderSortIcon(h),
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
                    checked ? renderCheckIcon(h) : null,
                  ),
                  h('span', { className: 'fm-sched-ws-name' }, pt.label),
                  h('span', { className: 'fm-sched-ws-dur' }, count > 0 ? String(count) : ''),
                )
              }),
            ),
      ),
    )
  }

  // Floating bottom glass dock [ 清单 | 筛选 ]
  const dock = h(
    'div',
    { className: 'fm-sched-dock-wrap' },
    h(
      'div',
      { className: 'fm-sched-dock' },
      h(
        'button',
        {
          type: 'button',
          className: sideTab === 'agenda' ? 'on' : '',
          'data-fm-sched-side-tab': 'agenda',
          onClick: () => onSetSideTab('agenda'),
        },
        '清单',
      ),
      h(
        'button',
        {
          type: 'button',
          className: sideTab === 'filter' ? 'on' : '',
          'data-fm-sched-side-tab': 'filter',
          onClick: () => onSetSideTab('filter'),
        },
        '筛选',
        hasActiveFilters ? h('span', { className: 'fm-sched-filter-dot' }) : null,
      ),
    ),
  )

  // Hoisted swatch popover outside `.fm-sched-ws-scroll` so bottom rows never clip (Minor #10)
  const swatchTargetWs = swatchOpenFor ? wsById.get(swatchOpenFor) || null : null
  const swatchActiveKey = swatchTargetWs ? resolveWsSwatchKey(swatchTargetWs, wsColorMap) : ''
  const hoistedSwatchPop = swatchTargetWs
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
          SCHEDULE_WS_SWATCHES.map((sw) =>
            h(
              'button',
              {
                key: sw.key,
                type: 'button',
                className: `fm-sched-swatch-opt${sw.key === swatchActiveKey ? ' on' : ''}`,
                style: { background: `var(${sw.cssVar})` },
                title: sw.label,
                onClick: () => onPickWorkspaceSwatch(swatchTargetWs.id, sw.key),
              },
              sw.key === swatchActiveKey ? renderCheckIcon(h) : null,
            ),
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

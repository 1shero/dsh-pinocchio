/**
 * Wave 1.5 independent Timeline view component (replaces `.fm-ai-flow` main area).
 * Supports:
 * - `phaseChaptersEnabled === false`: exact flat Wave 1 turn list (with 0ms 22-char truncation);
 * - `phaseChaptersEnabled === true` browse mode: SQLite unloaded earlier headers (`loaded: false`,
 *   no redundant "未加载原文"/"已完成" badges), Pencil SVG for user-defined chapters, 200-char
 *   expanded recap cards, and trailing neutral "进行中" group (0 Flash calls, default expanded);
 * - Explicit video-editor track (`✏️ 编辑`): divider drag-snap / nudge / merge / release-to-ongoing,
 *   hover-gap split (including inside "进行中"), bottom `＋ 闭合末尾阶段` manual cap, inline manual
 *   titles, and `✓ 确认分块并生成` / `✓ 确认保存（0 Token）` commit.
 * Zero module-level mutable state.
 */
import { infoCircleSvg } from '../ui/chrome-icons.js'
import { renderTurnBadge } from './dsh-primitives.js'
import { formatTriggerClock } from './native-rows.js'
import {
  PHASE_STATUS_LABELS,
  PHASE_TYPES,
  buildEditCommitPlan,
  countPrimaryDisplayTurns,
  createPhaseEditDraft,
  getOpenTailRange,
  hydratePhasesRealSeqs,
  mergeDraftAt,
  moveDraftBoundary,
  moveDraftLastClosedBoundary,
  phaseMatchesTurn,
  releaseDraftLastClosed,
  setDraftTitle,
  splitDraftAfter,
  splitDraftOpenTail,
  truncateRawTo22,
} from './phase-editor.js'
import { captureTimelineFlipRects, createTimelineDividerDragger, playTimelineFlipAnimation } from './timeline-drag.js'

const ONGOING_GROUP_ID = '__ongoing__'

function renderUserPencilSvg(h) {
  return h(
    'span',
    { className: 'fm-tl-user-pencil', title: '用户设定', 'aria-label': '用户设定' },
    h(
      'svg',
      {
        width: 12,
        height: 12,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M11.6 2.4a1.55 1.55 0 0 1 2.2 2.2L5.6 12.8l-3 .8.8-3 8.2-8.2Z' }),
      h('path', { d: 'M9.9 4.1l2.2 2.2' }),
    ),
  )
}

function renderTlChevSvg(h) {
  return h(
    'svg',
    {
      width: 11,
      height: 11,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.75,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      className: 'fm-tl-ch-chev',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M5.8 3.5 10.3 8l-4.5 4.5' }),
  )
}

function formatTlOrd(n) {
  const v = Number(n) || 0
  return v > 0 ? String(Math.floor(v)).padStart(2, '0') : ''
}

function renderPhaseTypePill(h, phaseType, customLabel) {
  const info = PHASE_TYPES[phaseType] || PHASE_TYPES.implement
  return h('span', { className: `fm-ph-pill fm-ph-type-${info.key}` }, customLabel || info.label)
}

function clearNonManualAffectedTitles(draft) {
  if (!draft || !Array.isArray(draft.phases)) return draft
  return Object.assign({}, draft, {
    phases: draft.phases.map((p) => (p && p.affected && !p.titleManual ? Object.assign({}, p, { title18: '' }) : p)),
  })
}

function cloneEditDraft(draft) {
  if (!draft) return null
  return Object.assign({}, draft, {
    phases: Array.isArray(draft.phases) ? draft.phases.map((p) => Object.assign({}, p)) : [],
  })
}

function matchesTurnQuery(item, q) {
  if (!q) return true
  if (!item || typeof item !== 'object') return false
  const haystack = [
    item.title22 || '',
    item.userExcerpt || '',
    item.userText || '',
    item.fullText || '',
    item.turn ? `#${item.turn}` : '',
  ]
    .join('\n')
    .toLowerCase()
  return haystack.includes(q)
}

function matchesPhaseQuery(ph, q) {
  if (!q) return true
  if (!ph || typeof ph !== 'object') return false
  const haystack = [formatTlOrd(ph.ordinal), ph.title18 || '', ph.oneLine36 || '', ph.recap200 || '']
    .join('\n')
    .toLowerCase()
  return haystack.includes(q)
}

export function sameTimelineViewProps(prev, next) {
  if (prev === next) return true
  if (!prev || !next) return false
  if (
    Boolean(prev.drawerMode && next.drawerMode) &&
    prev.drawerOpen === false &&
    next.drawerOpen === false &&
    prev.sessionId === next.sessionId
  ) {
    return true
  }
  return (
    prev.sessionId === next.sessionId &&
    prev.turns === next.turns &&
    prev.phases === next.phases &&
    prev.hasMore === next.hasMore &&
    prev.phaseChaptersEnabled === next.phaseChaptersEnabled &&
    prev.totalTurns === next.totalTurns &&
    prev.loadedFromTurn === next.loadedFromTurn &&
    prev.loadedMinSeq === next.loadedMinSeq &&
    prev.staleLegacyCount === next.staleLegacyCount &&
    prev.organizeJob === next.organizeJob &&
    prev.historySyncing === next.historySyncing &&
    prev.historySyncCapped === next.historySyncCapped &&
    prev.drawerMode === next.drawerMode &&
    prev.drawerOpen === next.drawerOpen &&
    prev.drawerLayout === next.drawerLayout &&
    prev.activePhaseId === next.activePhaseId &&
    prev.activeTurn === next.activeTurn &&
    prev.autoCloseOnJump === next.autoCloseOnJump &&
    prev.onIncrementalCheck === next.onIncrementalCheck &&
    prev.onOpenOrganize === next.onOpenOrganize &&
    prev.onCancelOrganize === next.onCancelOrganize &&
    prev.onOpenResegment === next.onOpenResegment &&
    prev.onPhaseContextMenu === next.onPhaseContextMenu &&
    prev.onShowPhaseRationale === next.onShowPhaseRationale &&
    prev.onLoadEarlierChapter === next.onLoadEarlierChapter &&
    prev.onSelectChapter === next.onSelectChapter &&
    prev.onCommitEdit === next.onCommitEdit &&
    prev.onLoadEarlier === next.onLoadEarlier &&
    prev.onResumeHistorySync === next.onResumeHistorySync &&
    prev.onSelectTurn === next.onSelectTurn &&
    prev.onToggleAutoCloseOnJump === next.onToggleAutoCloseOnJump &&
    prev.onEditModeChange === next.onEditModeChange &&
    prev.onClose === next.onClose
  )
}

export function createTimelineView(deps) {
  const h = deps.h
  const React = deps.React
  const shield = deps.shield || null
  const useLayout = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect
  const useMemoSafe = typeof React.useMemo === 'function' ? React.useMemo : (fn) => fn()

  function TimelineView(props) {
    const turns = Array.isArray(props.turns) ? props.turns : []
    const hasMore = Boolean(props.hasMore)
    const phaseChaptersEnabled = props.phaseChaptersEnabled === true
    const phases = Array.isArray(props.phases) ? props.phases : []
    const drawerMode = props.drawerMode === true
    const drawerOpen = props.drawerOpen !== false
    const drawerLayout = props.drawerLayout === 'docked' ? 'docked' : 'overlay'
    const activePhaseId = String(props.activePhaseId || '')
    const activeTurn = Number(props.activeTurn) || 0
    const autoCloseOnJump = Boolean(props.autoCloseOnJump)
    const onToggleAutoCloseOnJump =
      typeof props.onToggleAutoCloseOnJump === 'function' ? props.onToggleAutoCloseOnJump : null
    const onEditModeChange = typeof props.onEditModeChange === 'function' ? props.onEditModeChange : null
    const onClose = typeof props.onClose === 'function' ? props.onClose : null
    const loadedFromTurn =
      Number(props.loadedFromTurn) > 0 ? Math.floor(Number(props.loadedFromTurn)) : turns.length > 0 ? turns[0].turn : 1
    const totalTurns =
      Number(props.totalTurns) > 0
        ? Math.floor(Number(props.totalTurns))
        : turns.length > 0
          ? turns[turns.length - 1].turn
          : 0
    const organizeJob = props.organizeJob || null
    const onLoadEarlier = typeof props.onLoadEarlier === 'function' ? props.onLoadEarlier : null
    const onLoadEarlierChapter = typeof props.onLoadEarlierChapter === 'function' ? props.onLoadEarlierChapter : null
    const onSelectChapter = typeof props.onSelectChapter === 'function' ? props.onSelectChapter : null
    const onSelectTurn = typeof props.onSelectTurn === 'function' ? props.onSelectTurn : null
    const onOpenOrganize = typeof props.onOpenOrganize === 'function' ? props.onOpenOrganize : null
    const onIncrementalCheck = typeof props.onIncrementalCheck === 'function' ? props.onIncrementalCheck : null
    const onCancelOrganize = typeof props.onCancelOrganize === 'function' ? props.onCancelOrganize : null
    const onOpenResegment = typeof props.onOpenResegment === 'function' ? props.onOpenResegment : null
    const onCommitEdit = typeof props.onCommitEdit === 'function' ? props.onCommitEdit : null
    const onPhaseContextMenu = typeof props.onPhaseContextMenu === 'function' ? props.onPhaseContextMenu : null
    const onShowPhaseRationale = typeof props.onShowPhaseRationale === 'function' ? props.onShowPhaseRationale : null
    const historySyncing = Boolean(props.historySyncing)
    const historySyncCapped = Boolean(props.historySyncCapped)
    const onResumeHistorySync = typeof props.onResumeHistorySync === 'function' ? props.onResumeHistorySync : null
    const staleLegacyCount = Number(props.staleLegacyCount) || 0
    const loadedMinSeq =
      Number(props.loadedMinSeq) > 0
        ? Number(props.loadedMinSeq)
        : turns.reduce((m, t) => {
            const s = Number(t && (t.startSeq || t.seq)) || 0
            return s > 0 && s < m ? s : m
          }, Infinity)

    // Treat any phase whose full seq/turn span has already arrived in `turns` as loaded immediately
    // without waiting for an extra SQLite phase re-hydration round-trip.
    const effectivePhases = useMemoSafe(
      () =>
        phases.map((p) => {
          if (!p || p.loaded !== false) return p
          const hasTurns = turns.some((t) => phaseMatchesTurn(p, t))
          const ps = Number(p.startSeq) || 0
          const coveredStart =
            ps > 0 && Number.isFinite(loadedMinSeq)
              ? loadedMinSeq <= ps || !hasMore
              : loadedFromTurn <= p.startTurn || !hasMore
          return hasTurns && coveredStart ? Object.assign({}, p, { loaded: true }) : p
        }),
      [phases, turns, loadedMinSeq, loadedFromTurn, hasMore],
    )

    // Precompute browse-mode chapter/turn buckets so highlighting `activePhaseId` / `activeTurn`
    // or toggling chapter accordions never re-runs the O(turns * phases) matcher.
    const browsePartition = useMemoSafe(() => {
      const openTailRange = getOpenTailRange(effectivePhases, loadedFromTurn, totalTurns)
      const lastEndSeq = effectivePhases.reduce((m, p) => Math.max(m, Number(p && p.endSeq) || 0), 0)
      const useSeqTail =
        effectivePhases.length > 0 &&
        lastEndSeq > 0 &&
        effectivePhases.every((p) => Number(p.startSeq) > 0 && Number(p.endSeq) >= Number(p.startSeq)) &&
        turns.some((t) => Number(t && t.seq) > 0)
      const tailTurns = useSeqTail
        ? turns.filter((t) => Number(t && t.seq) > lastEndSeq)
        : openTailRange
          ? turns.filter((t) => t.turn >= openTailRange.startTurn && t.turn <= openTailRange.endTurn)
          : []
      const turnsByPhaseIdx = effectivePhases.map(() => [])
      const gapBeforePhase = effectivePhases.map(() => [])
      const browseTailTurns = []
      const openTailSet = new Set(tailTurns)
      for (let ti = 0; ti < turns.length; ti += 1) {
        const t = turns[ti]
        let matchedIdx = -1
        for (let pIdx = 0; pIdx < effectivePhases.length; pIdx += 1) {
          if (phaseMatchesTurn(effectivePhases[pIdx], t)) {
            matchedIdx = pIdx
            break
          }
        }
        if (matchedIdx >= 0) {
          turnsByPhaseIdx[matchedIdx].push(t)
          continue
        }
        if (openTailSet.has(t)) {
          browseTailTurns.push(t)
          continue
        }
        const ts = Number(t && t.seq) || 0
        let insertBefore = -1
        for (let pIdx = 0; pIdx < effectivePhases.length; pIdx += 1) {
          const ph = effectivePhases[pIdx]
          const ps = Number(ph && ph.startSeq) || 0
          const precedes = ps > 0 && ts > 0 ? ts < ps : Number(t && t.turn) < Number(ph && ph.startTurn)
          if (precedes) {
            insertBefore = pIdx
            break
          }
        }
        if (insertBefore >= 0) gapBeforePhase[insertBefore].push(t)
        else browseTailTurns.push(t)
      }
      return { openTailRange, tailTurns, turnsByPhaseIdx, gapBeforePhase, browseTailTurns }
    }, [effectivePhases, turns, loadedFromTurn, totalTurns])

    const listRef = React.useRef(null)
    const [expandedIds, setExpandedIds] = React.useState(() => new Set([ONGOING_GROUP_ID]))
    const [closingIds, setClosingIds] = React.useState(() => new Set())
    const closingTimersRef = React.useRef(new Map())
    const [editMode, setEditMode] = React.useState(false)
    const [pendingEnterEdit, setPendingEnterEdit] = React.useState(false)
    const [editDraft, setEditDraft] = React.useState(null)
    const [undoStack, setUndoStack] = React.useState([])
    const [editingTitleId, setEditingTitleId] = React.useState(null)
    const [editingTitleVal, setEditingTitleVal] = React.useState('')
    const [hydratingPhaseId, setHydratingPhaseId] = React.useState(null)
    const [crossedTurn, setCrossedTurn] = React.useState(0)
    const [draggingDividerKey, setDraggingDividerKey] = React.useState(null)
    const [filterText, setFilterText] = React.useState('')
    const editDraftRef = React.useRef(null)
    const undoStackRef = React.useRef([])
    const pendingFlipRef = React.useRef(null)
    const dragStateRef = React.useRef(null)
    const dragCleanupRef = React.useRef(null)
    const dragLayoutSyncedRef = React.useRef(true)
    const pointerInsideRef = React.useRef(false)
    const lastEditNotifiedRef = React.useRef(false)
    const onEditModeChangeRef = React.useRef(onEditModeChange)
    onEditModeChangeRef.current = onEditModeChange
    editDraftRef.current = editDraft
    undoStackRef.current = undoStack

    const scrollActiveIntoTimelineList = (node, activeEl) => {
      if (!node || !activeEl) return false
      if (typeof activeEl.getBoundingClientRect === 'function' && typeof node.getBoundingClientRect === 'function') {
        const nr = node.getBoundingClientRect()
        const er = activeEl.getBoundingClientRect()
        if (nr.height > 0 && er.height > 0) {
          if (er.top >= nr.top && er.bottom <= nr.bottom) return true
          if (er.top < nr.top) {
            node.scrollTop = Math.max(0, (Number(node.scrollTop) || 0) + (er.top - nr.top) - 6)
          } else if (er.bottom > nr.bottom) {
            node.scrollTop = Math.max(0, (Number(node.scrollTop) || 0) + (er.bottom - nr.bottom) + 6)
          }
          return true
        }
      }
      if (typeof activeEl.offsetTop === 'number' && typeof node.clientHeight === 'number' && node.clientHeight > 0) {
        const top = activeEl.offsetTop
        const bottom = top + (Number(activeEl.offsetHeight) || 0)
        const curTop = Number(node.scrollTop) || 0
        if (top < curTop) node.scrollTop = Math.max(0, top - 6)
        else if (bottom > curTop + node.clientHeight) node.scrollTop = Math.max(0, bottom - node.clientHeight + 6)
        return true
      }
      return false
    }

    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        if (drawerMode && !drawerOpen) return
        const node = listRef.current
        if (!node) return
        if (drawerMode && (activePhaseId || activeTurn > 0) && typeof node.querySelector === 'function') {
          const activeEl =
            node.querySelector('.fm-tl-chapter.is-reading') ||
            node.querySelector('.fm-ai-timeline-item.is-reading-turn')
          if (scrollActiveIntoTimelineList(node, activeEl)) return
        }
        if (typeof node.scrollHeight === 'number') {
          node.scrollTop = node.scrollHeight
        }
      }, [])

      React.useEffect(() => {
        if (!drawerMode || !drawerOpen || editMode || pointerInsideRef.current) return
        const node = listRef.current
        if (!node || typeof node.querySelector !== 'function') return
        const activeEl =
          (activePhaseId && node.querySelector('.fm-tl-chapter.is-reading')) ||
          (activeTurn > 0 && node.querySelector('.fm-ai-timeline-item.is-reading-turn'))
        scrollActiveIntoTimelineList(node, activeEl)
      }, [drawerMode, drawerOpen, editMode, activePhaseId, activeTurn])

      React.useEffect(() => {
        const nextEditing = Boolean(editMode)
        if (lastEditNotifiedRef.current !== nextEditing) {
          lastEditNotifiedRef.current = nextEditing
          if (onEditModeChangeRef.current) onEditModeChangeRef.current(nextEditing)
        }
      }, [editMode])

      React.useEffect(() => {
        if (!phaseChaptersEnabled && (editMode || pendingEnterEdit)) {
          setEditMode(false)
          setPendingEnterEdit(false)
          setEditDraft(null)
          setUndoStack([])
          setEditingTitleId(null)
        }
      }, [phaseChaptersEnabled, editMode, pendingEnterEdit])

      React.useEffect(() => {
        setEditMode(false)
        setPendingEnterEdit(false)
        setEditDraft(null)
        setUndoStack([])
        setEditingTitleId(null)
        setHydratingPhaseId(null)
        setFilterText('')
        for (const timer of closingTimersRef.current.values()) clearTimeout(timer)
        closingTimersRef.current.clear()
        setClosingIds(new Set())
        setExpandedIds(new Set([ONGOING_GROUP_ID]))
      }, [props.sessionId || ''])

      React.useEffect(() => {
        if (!pendingEnterEdit || historySyncing || !phaseChaptersEnabled) return
        setPendingEnterEdit(false)
        const initial = createPhaseEditDraft(effectivePhases)
        editDraftRef.current = initial
        setEditDraft(initial)
        setUndoStack([])
        setEditingTitleId(null)
        setEditMode(true)
      }, [pendingEnterEdit, historySyncing, phaseChaptersEnabled])

      React.useEffect(
        () => () => {
          if (typeof dragCleanupRef.current === 'function') dragCleanupRef.current()
          for (const timer of closingTimersRef.current.values()) clearTimeout(timer)
          closingTimersRef.current.clear()
          if (lastEditNotifiedRef.current) {
            lastEditNotifiedRef.current = false
            if (onEditModeChangeRef.current) onEditModeChangeRef.current(false)
          }
        },
        [],
      )
    }

    if (typeof useLayout === 'function') {
      useLayout(() => {
        dragLayoutSyncedRef.current = true
        const before = pendingFlipRef.current
        if (!before) return
        pendingFlipRef.current = null
        playTimelineFlipAnimation(listRef.current, before)
      }, [editDraft])
    }

    const filterQuery =
      !editMode && drawerMode
        ? String(filterText || '')
            .trim()
            .toLowerCase()
        : ''
    const filterActive = filterQuery.length > 0

    const renderFilterBar = () => {
      if (!drawerMode || editMode) return null
      return h(
        'div',
        { className: 'fm-tl-filter-row' },
        h('input', {
          type: 'search',
          className: 'fm-tl-filter-input',
          'data-tl-filter-input': '1',
          value: filterText,
          placeholder: '筛选章节或轮次…',
          'aria-label': '筛选章节或轮次',
          onChange: (ev) => setFilterText(ev && ev.target ? String(ev.target.value || '') : ''),
          onKeyDown: (ev) => {
            if (ev && ev.key === 'Escape' && filterText) {
              if (typeof ev.preventDefault === 'function') ev.preventDefault()
              if (typeof ev.stopPropagation === 'function') ev.stopPropagation()
              setFilterText('')
            }
          },
        }),
        filterText
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-tl-filter-clear',
                'data-tl-filter-clear': '1',
                title: '清空筛选',
                'aria-label': '清空筛选',
                onClick: () => setFilterText(''),
              },
              '×',
            )
          : null,
      )
    }

    const renderDrawerFooter = () => {
      if (!drawerMode || editMode || drawerLayout !== 'overlay') return null
      return h(
        'div',
        { className: 'fm-tl-drawer-foot' },
        h(
          'label',
          { className: 'fm-tl-auto-close-label' },
          h('input', {
            type: 'checkbox',
            'data-tl-auto-close': '1',
            checked: autoCloseOnJump,
            onChange: (ev) => {
              if (onToggleAutoCloseOnJump) onToggleAutoCloseOnJump(Boolean(ev && ev.target && ev.target.checked))
            },
          }),
          h('span', null, '跳转后自动收起'),
        ),
      )
    }

    const renderCloseDrawerButton = () => {
      if (!drawerMode) return null
      return h(
        'button',
        {
          key: 'close-drawer',
          type: 'button',
          className: 'fm-phase-btn fm-tl-close-btn',
          'data-tl-action': 'close-drawer',
          title: '收起书签大纲 ([)',
          'aria-label': '收起书签大纲',
          onClick: () => {
            if (onClose) onClose()
          },
        },
        '×',
      )
    }

    const renderFlatTurnButton = (item) => {
      const clock = item.time ? formatTriggerClock(item.time) : ''
      const hasChanges = item.changedCount > 0
      const hasDiffCounts = Boolean(item.added || item.deleted)
      const titleText = item.title22 || truncateRawTo22(item.fullText)
      const isTrunc = !item.title22 && Boolean(item.fullText)
      const isReadingTurn = activeTurn > 0 && Number(item && item.turn) === activeTurn
      const filesSummary = hasChanges
        ? `变动 ${item.changedCount} 个文件` + (hasDiffCounts ? `（+${item.added} -${item.deleted}）` : '')
        : ''
      const btnTitle = filesSummary ? `${titleText} · ${filesSummary}` : titleText
      return h(
        'button',
        {
          key: 'tl-' + item.turn + '-' + item.seq,
          type: 'button',
          role: 'listitem',
          className: 'fm-ai-timeline-item' + (isReadingTurn ? ' is-reading-turn' : ''),
          'data-turn': item.turn,
          title: btnTitle,
          onClick: () => onSelectTurn && onSelectTurn(item),
        },
        h(
          'div',
          { className: 'fm-ai-timeline-top' },
          renderTurnBadge(h, item),
          h(
            'span',
            { className: 'fm-ai-timeline-user', title: item.userExcerpt || '' },
            item.userExcerpt || '继续执行',
          ),
          clock ? h('span', { className: 'fm-ai-timeline-time' }, clock) : null,
        ),
        h(
          'div',
          { className: 'fm-ai-timeline-main' },
          h('span', { className: 'fm-ai-timeline-title' + (isTrunc ? ' is-raw-trunc' : '') }, titleText),
          isTrunc ? h('span', { className: 'fm-tl-trunc-pill' }, '前22字') : null,
          hasChanges
            ? h(
                'span',
                { className: 'fm-ai-timeline-files', title: filesSummary },
                h('span', { className: 'fm-tl-files-cnt' }, `📄 ${item.changedCount}`),
                hasDiffCounts
                  ? h('span', { className: 'fm-tl-files-diff' }, ` · +${item.added} -${item.deleted}`)
                  : null,
              )
            : null,
        ),
      )
    }

    // ── Mode 1: Flat Wave 1 View (when phaseChaptersEnabled is false / omitted) ──
    if (!phaseChaptersEnabled) {
      const flatTurns = filterActive ? turns.filter((t) => matchesTurnQuery(t, filterQuery)) : turns
      const flatList = h(
        'div',
        {
          className: 'fm-ai-timeline',
          ref: listRef,
          role: 'list',
          'aria-label': '对话时间线',
          'data-fm-ai-timeline': drawerMode ? undefined : '1',
          onPointerEnter: () => {
            pointerInsideRef.current = true
          },
          onPointerLeave: () => {
            pointerInsideRef.current = false
          },
        },
        flatTurns.length === 0
          ? h(
              'div',
              { className: 'fm-ai-timeline-empty' },
              filterActive ? '没有匹配的对话轮次' : '当前会话暂无可回溯的对话轮次',
            )
          : flatTurns.map(renderFlatTurnButton),
      )
      if (!drawerMode) return flatList
      const flatTotal = turns.length > 0 ? countPrimaryDisplayTurns(turns) : totalTurns
      return h(
        'div',
        { className: 'fm-ai-timeline-shell is-drawer-shell', 'data-fm-ai-timeline': '1' },
        h(
          'div',
          { className: 'fm-tl-topbar is-drawer' },
          h(
            'div',
            { className: 'fm-tl-topbar-left' },
            h('span', null, `大纲 · ${flatTotal} 轮`),
            h('span', { className: 'fm-tl-mode-badge' }, drawerLayout === 'docked' ? '并排' : '浮层'),
          ),
          h('div', { className: 'fm-tl-topbar-right' }, renderCloseDrawerButton()),
        ),
        renderFilterBar(),
        flatList,
        renderDrawerFooter(),
      )
    }

    // ── Mode 2: Wave 1.5 Chapter Tree & Explicit Video-Editor Track ──
    const activePhases = editMode && editDraft ? editDraft.phases : effectivePhases
    const openTail =
      editMode && editDraft ? getOpenTailRange(activePhases, loadedFromTurn, totalTurns) : browsePartition.openTailRange
    const openTailTurns =
      editMode && editDraft
        ? openTail
          ? turns.filter((t) => t.turn >= openTail.startTurn && t.turn <= openTail.endTurn)
          : []
        : browsePartition.tailTurns

    const cancelCloseUnmount = (ids) => {
      if (!Array.isArray(ids) || ids.length === 0) return
      let removed = false
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i]
        const timer = closingTimersRef.current.get(id)
        if (timer) {
          clearTimeout(timer)
          closingTimersRef.current.delete(id)
          removed = true
        }
      }
      if (removed) {
        setClosingIds((prev) => {
          if (prev.size === 0) return prev
          const next = new Set(prev)
          for (let i = 0; i < ids.length; i += 1) next.delete(ids[i])
          return next.size === prev.size ? prev : next
        })
      }
    }

    const scheduleCloseUnmount = (ids) => {
      if (!Array.isArray(ids) || ids.length === 0 || typeof document === 'undefined') return
      setClosingIds((prev) => {
        const next = new Set(prev)
        for (let i = 0; i < ids.length; i += 1) next.add(ids[i])
        return next
      })
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i]
        const existing = closingTimersRef.current.get(id)
        if (existing) clearTimeout(existing)
        const timer = setTimeout(() => {
          closingTimersRef.current.delete(id)
          setClosingIds((prev) => {
            if (!prev.has(id)) return prev
            const next = new Set(prev)
            next.delete(id)
            return next
          })
        }, 280)
        closingTimersRef.current.set(id, timer)
      }
    }

    const toggleExpand = (id) => {
      if (expandedIds.has(id)) {
        scheduleCloseUnmount([id])
      } else {
        cancelCloseUnmount([id])
      }
      setExpandedIds((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    }

    const captureFlipRects = () => {
      pendingFlipRef.current = captureTimelineFlipRects(listRef.current)
    }

    const hydrateDraftRealSeqs = (draft) => {
      if (!draft || !Array.isArray(draft.phases) || turns.length === 0) return draft
      return Object.assign({}, draft, { phases: hydratePhasesRealSeqs(draft.phases, turns) })
    }

    const applyDraftChange = (updater, { pushUndo = true } = {}) => {
      const prev = editDraftRef.current
      if (!prev) {
        dragLayoutSyncedRef.current = true
        return
      }
      const nextRaw = updater(prev)
      if (!nextRaw || nextRaw === prev) {
        dragLayoutSyncedRef.current = true
        return
      }
      const next = hydrateDraftRealSeqs(clearNonManualAffectedTitles(nextRaw))
      captureFlipRects()
      if (pushUndo) {
        const nextStack = undoStackRef.current.concat([cloneEditDraft(prev)])
        undoStackRef.current = nextStack
        setUndoStack(nextStack)
      }
      editDraftRef.current = next
      setEditDraft(next)
    }

    const enterEdit = () => {
      if (historySyncing) {
        setPendingEnterEdit(true)
        return
      }
      const initial = createPhaseEditDraft(effectivePhases)
      editDraftRef.current = initial
      setEditDraft(initial)
      undoStackRef.current = []
      setUndoStack([])
      setEditingTitleId(null)
      setEditMode(true)
    }

    const cancelEdit = () => {
      if (typeof dragCleanupRef.current === 'function') dragCleanupRef.current()
      setEditMode(false)
      setPendingEnterEdit(false)
      setEditDraft(null)
      undoStackRef.current = []
      setUndoStack([])
      setEditingTitleId(null)
    }

    const confirmEdit = () => {
      if (typeof dragCleanupRef.current === 'function') dragCleanupRef.current()
      if (!editDraft) {
        cancelEdit()
        return
      }
      const plan = buildEditCommitPlan(editDraft)
      setEditMode(false)
      setEditDraft(null)
      undoStackRef.current = []
      setUndoStack([])
      setEditingTitleId(null)
      if (onCommitEdit) onCommitEdit(plan)
    }

    const undoEdit = () => {
      const stack = undoStackRef.current
      if (!stack.length) return
      const last = stack[stack.length - 1]
      const nextStack = stack.slice(0, -1)
      captureFlipRects()
      undoStackRef.current = nextStack
      setUndoStack(nextStack)
      editDraftRef.current = last
      setEditDraft(last)
      setEditingTitleId(null)
    }

    const commitInlineRename = (cancel = false) => {
      const pid = editingTitleId
      setEditingTitleId(null)
      if (cancel || !pid || !editDraftRef.current) return
      const trimmed = String(editingTitleVal || '').trim()
      const cur = editDraftRef.current.phases.find((p) => p && p.phaseId === pid)
      if (!cur || trimmed === String(cur.title18 || '')) return
      const snapshot = cloneEditDraft(editDraftRef.current)
      const nextStack = undoStackRef.current.concat([snapshot])
      undoStackRef.current = nextStack
      setUndoStack(nextStack)
      setEditDraft((prev) => {
        if (!prev) return prev
        const next = setDraftTitle(prev, pid, trimmed)
        editDraftRef.current = next
        return next
      })
    }

    const rawStartPointerDividerDrag = createTimelineDividerDragger({
      listRef,
      editDraftRef,
      undoStackRef,
      dragStateRef,
      dragCleanupRef,
      dragLayoutSyncedRef,
      shield,
      cloneEditDraft,
      setCrossedTurn,
      setDraggingDividerKey,
      setUndoStack,
      applyDraftChange,
    })

    const startPointerDividerDrag = (event, cutIdx, isTailCut) =>
      rawStartPointerDividerDrag(event, cutIdx, isTailCut, { editMode, totalTurns })

    // ── Topbar Controls (hidden in editMode — unified bottom Apple Pill Dock finishes edit) ──
    let rightControls = null
    let drawerSecondaryActions = null
    if (!editMode) {
      const collapsibleIds = activePhases
        .map((p) => p.phaseId)
        .concat(openTailTurns.length > 0 && activePhases.length > 0 ? [ONGOING_GROUP_ID] : [])
      const allOpen = collapsibleIds.length > 0 && collapsibleIds.every((id) => expandedIds.has(id))
      const resumeSyncBtn =
        historySyncCapped && hasMore && onResumeHistorySync
          ? h(
              'button',
              {
                key: 'resume-sync',
                type: 'button',
                className: 'fm-phase-btn',
                'data-tl-action': 'resume-sync',
                onClick: onResumeHistorySync,
              },
              '同步中断 · 重试',
            )
          : null
      const toggleAllBtn =
        collapsibleIds.length > 0
          ? h(
              'button',
              {
                key: 'toggle-all',
                type: 'button',
                className: 'fm-phase-btn',
                'data-tl-action': 'toggle-all',
                title: allOpen ? '全部收起' : '全部展开',
                onClick: () => {
                  if (allOpen) {
                    scheduleCloseUnmount(collapsibleIds)
                    setExpandedIds(new Set())
                  } else {
                    cancelCloseUnmount(collapsibleIds)
                    setExpandedIds(new Set(collapsibleIds))
                  }
                },
              },
              drawerMode ? (allOpen ? '收起' : '展开') : allOpen ? '全部收起' : '全部展开',
            )
          : null
      const incCheckBtn = onIncrementalCheck
        ? h(
            'button',
            {
              key: 'inc-check',
              type: 'button',
              className: 'fm-phase-btn' + (organizeJob ? ' is-primary' : ''),
              'data-tl-action': 'incremental-check',
              title: '使用高精度 Agent 对未闭合轮次执行一次增量分块',
              onClick: () => (organizeJob && onCancelOrganize ? onCancelOrganize() : onIncrementalCheck()),
            },
            organizeJob ? '停止检测' : '增量检测',
          )
        : null
      const resegBtn = h(
        'button',
        {
          key: 'reseg',
          type: 'button',
          className: 'fm-phase-btn',
          'data-tl-action': activePhases.length > 0 ? 'resegment' : 'organize',
          onClick: () => {
            if (activePhases.length > 0 && onOpenResegment) onOpenResegment()
            else if (onOpenOrganize) onOpenOrganize()
          },
        },
        activePhases.length > 0 ? '↻ 重划' : '📚 整理',
      )
      const editBtn =
        turns.length > 0 || activePhases.length > 0
          ? h(
              'button',
              {
                key: 'edit',
                type: 'button',
                className: 'fm-phase-btn',
                'data-tl-action': 'enter-edit',
                disabled: pendingEnterEdit,
                onClick: enterEdit,
              },
              pendingEnterEdit ? '同步中…' : drawerMode ? '编辑' : '✏️ 编辑',
            )
          : null

      if (drawerMode) {
        rightControls = [toggleAllBtn, editBtn, renderCloseDrawerButton()]
        drawerSecondaryActions = [resumeSyncBtn, incCheckBtn, resegBtn].filter(Boolean)
      } else {
        rightControls = [resumeSyncBtn, toggleAllBtn, incCheckBtn, resegBtn, editBtn]
      }
    } else if (drawerMode) {
      rightControls = [renderCloseDrawerButton()]
    }

    const displayTotalTurns = turns.length > 0 ? countPrimaryDisplayTurns(turns) : totalTurns
    const leftSummary = drawerMode
      ? editMode
        ? `${activePhases.length} 章 · 编排`
        : activePhases.length > 0
          ? `${activePhases.length} 章 · ${displayTotalTurns} 轮`
          : `进行中 · ${displayTotalTurns} 轮`
      : editMode
        ? `${activePhases.length} 个阶段 · 编排书签`
        : activePhases.length > 0
          ? `${activePhases.length} 个阶段${openTailTurns.length > 0 ? ' + 进行中' : ''} · ${displayTotalTurns} 轮`
          : `进行中 · ${displayTotalTurns} 轮`

    const orgBanner = organizeJob
      ? h(
          'div',
          { className: 'fm-tl-org-banner', 'data-tl-org-banner': '1' },
          h(
            'div',
            { className: 'fm-tl-org-text' },
            organizeJob.stageLabel ||
              (organizeJob.stage === 'inspecting'
                ? 'Agent 正在复核原文…'
                : organizeJob.stage === 'thinking'
                  ? 'Agent 深度思考分块中…'
                  : '正在准备对话线索…'),
          ),
          onCancelOrganize
            ? h('button', { type: 'button', className: 'fm-phase-btn is-danger', onClick: onCancelOrganize }, '停止')
            : null,
        )
      : null

    let bodyNodes = []

    if (editMode && editDraft) {
      // ── IN-FLOW MAGNETIC BOOKMARK EDITOR ──
      const trackChildren = []
      let prevEdPt = ''
      let edSameRun = 0
      editDraft.phases.forEach((ph, idx) => {
        const pt = ph.phaseType || 'implement'
        edSameRun = pt === prevEdPt ? edSameRun + 1 : 0
        prevEdPt = pt
        const isBarRight = edSameRun % 2 === 1
        const ordText = formatTlOrd(ph.ordinal || idx + 1)
        if (ph.loaded === false || ph.inherited === true) {
          trackChildren.push(
            h(
              'div',
              {
                key: 'ed-ro-' + ph.phaseId,
                className: `fm-tl-chapter is-unloaded fm-ph-type-${pt}` + (isBarRight ? ' is-bar-right' : ''),
              },
              h(
                'div',
                { className: 'fm-tl-ch-head' },
                h(
                  'div',
                  { className: 'fm-tl-ch-row1' },
                  ordText ? h('span', { className: 'fm-phase-ord' }, ordText) : null,
                  h(
                    'div',
                    { className: 'fm-ph-title-group' },
                    h('span', { className: 'fm-tl-ch-title' }, ph.title18),
                    renderPhaseTypePill(h, pt),
                  ),
                ),
              ),
            ),
          )
          return
        }
        // Edit mode ALWAYS groups draft phases by canonical `startTurn..endTurn` so divider dragging
        // never breaks when pure `phase-editor` state updates turn boundaries before seq re-hydration.
        const phTurns = turns.filter((t) => t.turn >= ph.startTurn && t.turn <= ph.endTurn)
        const phPrimaryCount = countPrimaryDisplayTurns(phTurns)
        const isLast = idx === editDraft.phases.length - 1
        const nextPh = editDraft.phases[idx + 1]
        const isEditingTitle = editingTitleId === ph.phaseId

        trackChildren.push(
          h(
            'div',
            {
              key: 'ed-' + ph.phaseId,
              className:
                `fm-ed-block fm-ph-type-${pt}` +
                (isBarRight ? ' is-bar-right' : '') +
                (ph.affected ? ' is-affected' : ''),
              'data-ed-phase': ph.phaseId,
            },
            h(
              'div',
              { className: 'fm-ed-block-head' },
              ordText ? h('span', { className: 'fm-phase-ord' }, ordText) : null,
              h(
                'div',
                { className: 'fm-ph-title-group' },
                isEditingTitle
                  ? h('input', {
                      type: 'text',
                      autoFocus: true,
                      className: 'fm-ed-title-input',
                      value: editingTitleVal,
                      placeholder: '输入标题（留空自动命名）',
                      'data-ed-title': ph.phaseId,
                      onChange: (ev) => setEditingTitleVal(ev && ev.target ? String(ev.target.value || '') : ''),
                      onBlur: () => commitInlineRename(false),
                      onKeyDown: (ev) => {
                        if (ev && ev.key === 'Enter') {
                          ev.preventDefault()
                          commitInlineRename(false)
                        } else if (ev && ev.key === 'Escape') {
                          ev.preventDefault()
                          commitInlineRename(true)
                        }
                      },
                    })
                  : h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-ed-title-btn' + (ph.titleManual ? ' is-manual' : ''),
                        'data-ed-title': ph.phaseId,
                        title: '点击原地重命名',
                        onClick: () => {
                          setEditingTitleId(ph.phaseId)
                          setEditingTitleVal(ph.title18 || '')
                        },
                      },
                      h(
                        'span',
                        { className: 'fm-ed-title-text' + (!ph.title18 ? ' is-placeholder' : '') },
                        ph.title18 || '自动命名',
                      ),
                      h('span', { className: 'fm-ed-pencil-cue', 'aria-hidden': 'true' }, renderUserPencilSvg(h)),
                    ),
                renderPhaseTypePill(h, pt),
              ),
              phPrimaryCount > 0 ? h('span', { className: 'fm-tl-ch-range' }, `${phPrimaryCount} 轮`) : null,
            ),
            h(
              'div',
              { className: 'fm-ed-block-turns' },
              phTurns.map((t, tIdx) => [
                h(
                  'div',
                  {
                    key: 'edt-' + t.turn,
                    className: 'fm-ed-turn-row' + (crossedTurn === t.turn ? ' is-crossed' : ''),
                    'data-turn': t.turn,
                    'data-flip-id': 'turn-' + t.turn,
                  },
                  renderTurnBadge(h, t),
                  h('span', { className: 'fm-ed-turn-title' }, t.title22 || truncateRawTo22(t.fullText)),
                ),
                tIdx < phTurns.length - 1
                  ? h(
                      'div',
                      { key: 'edg-' + t.turn, className: 'fm-ed-gap', 'data-after-turn': t.turn },
                      h('span', { className: 'fm-ed-gap-line' }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-ed-gap-btn',
                          'data-tl-split-after': t.turn,
                          onClick: () => applyDraftChange((prev) => splitDraftAfter(prev, t.turn)),
                        },
                        '＋ 在此处插入分界',
                      ),
                    )
                  : null,
              ]),
            ),
          ),
        )

        if (nextPh && nextPh.loaded !== false && nextPh.inherited !== true) {
          trackChildren.push(
            h(
              'div',
              { key: 'edcut-' + idx, className: 'fm-ed-divider-wrap', 'data-flip-id': 'div-' + ph.phaseId },
              h(
                'div',
                {
                  className: 'fm-ed-divider' + (draggingDividerKey === String(idx) ? ' is-dragging' : ''),
                  'data-divider-idx': idx,
                  'data-tail-cut': '0',
                  onPointerDown: (ev) => startPointerDividerDrag(ev, idx, false),
                },
                h('span', { className: 'fm-ed-grip', 'aria-hidden': 'true' }, '⋮⋮'),
                h('span', { className: 'fm-ed-div-hint', 'aria-hidden': 'true' }, '上下拖移'),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-ed-div-del',
                    'data-tl-merge-cut': idx,
                    title: '合并相邻两章',
                    'aria-label': '合并相邻两章',
                    onClick: (ev) => {
                      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
                      applyDraftChange((prev) => mergeDraftAt(prev, idx))
                    },
                  },
                  '×',
                ),
              ),
            ),
          )
        } else if (isLast && !ph.inherited) {
          trackChildren.push(
            h(
              'div',
              { key: 'edcut-tail', className: 'fm-ed-divider-wrap', 'data-flip-id': 'div-' + ph.phaseId },
              h(
                'div',
                {
                  className: 'fm-ed-divider is-tail-cut' + (draggingDividerKey === 'tail' ? ' is-dragging' : ''),
                  'data-divider-idx': idx,
                  'data-tail-cut': '1',
                  onPointerDown: (ev) => startPointerDividerDrag(ev, idx, true),
                },
                h('span', { className: 'fm-ed-grip', 'aria-hidden': 'true' }, '⋮⋮'),
                h('span', { className: 'fm-ed-div-hint', 'aria-hidden': 'true' }, '上下拖移'),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-ed-div-del',
                    'data-tl-action': 'release-tail',
                    title: '释放回进行中',
                    'aria-label': '释放回进行中',
                    onClick: (ev) => {
                      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
                      applyDraftChange((prev) => releaseDraftLastClosed(prev))
                    },
                  },
                  '×',
                ),
              ),
            ),
          )
        }
      })

      if (openTailTurns.length > 0 && openTail) {
        const openTailPrimaryCount = countPrimaryDisplayTurns(openTailTurns)
        trackChildren.push(
          h(
            'div',
            {
              key: 'ed-ongoing',
              className: 'fm-ed-block is-ongoing',
              'data-ed-ongoing': 'true',
            },
            h(
              'div',
              { className: 'fm-ed-block-head' },
              h('span', { className: 'fm-tl-ongoing-dot', 'aria-hidden': 'true' }),
              h('span', { className: 'fm-tl-ch-title' }, '进行中'),
              openTailPrimaryCount > 0
                ? h('span', { className: 'fm-tl-ch-range' }, `${openTailPrimaryCount} 轮`)
                : null,
            ),
            h(
              'div',
              { className: 'fm-ed-block-turns' },
              openTailTurns.map((t, tIdx) => [
                h(
                  'div',
                  {
                    key: 'edot-' + t.turn,
                    className: 'fm-ed-turn-row' + (crossedTurn === t.turn ? ' is-crossed' : ''),
                    'data-turn': t.turn,
                    'data-flip-id': 'turn-' + t.turn,
                  },
                  renderTurnBadge(h, t),
                  h('span', { className: 'fm-ed-turn-title' }, t.title22 || truncateRawTo22(t.fullText)),
                ),
                tIdx < openTailTurns.length - 1
                  ? h(
                      'div',
                      { key: 'edog-' + t.turn, className: 'fm-ed-gap', 'data-after-turn': t.turn },
                      h('span', { className: 'fm-ed-gap-line' }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-ed-gap-btn',
                          'data-tl-split-tail': t.turn,
                          onClick: () =>
                            applyDraftChange((prev) => splitDraftOpenTail(prev, t.turn, loadedFromTurn, totalTurns)),
                        },
                        '＋ 在此处切分阶段',
                      ),
                    )
                  : null,
              ]),
            ),
            h(
              'div',
              { className: 'fm-ed-tail-close-row' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-ed-tail-close-btn',
                  'data-tl-action': 'cap-tail',
                  onClick: () =>
                    applyDraftChange((prev) => splitDraftOpenTail(prev, openTail.endTurn, loadedFromTurn, totalTurns)),
                },
                '＋ 闭合末尾阶段',
              ),
            ),
          ),
        )
      }

      bodyNodes = [h('div', { key: 'ed-track', className: 'fm-ed-track' }, trackChildren)]
    } else if (activePhases.length > 0) {
      // ── BROWSE MODE: CLOSED CHAPTER TREE + CHRONOLOGICAL UNGROUPED GAPS + TRAILING "进行中" ──
      // Reuse memoized chapter/turn buckets from `browsePartition`.
      // In bookmark drawer mode (`drawerMode === true`), keep closed chapter bodies
      // unmounted until expanded (or while their 280ms close transition runs) so a
      // 200+ turn drawer does not carry ~1,500 hidden CSS-grid DOM nodes alongside
      // the live `.fm-ai-flow` waterfall.
      const lazyClosedBody = drawerMode
      const { turnsByPhaseIdx, gapBeforePhase, browseTailTurns } = browsePartition

      let prevPt = ''
      let sameRun = 0
      bodyNodes = []
      activePhases.forEach((ph, pIdx) => {
        const gapItems = filterActive
          ? gapBeforePhase[pIdx].filter((t) => matchesTurnQuery(t, filterQuery))
          : gapBeforePhase[pIdx]
        if (gapItems.length > 0) {
          bodyNodes.push(
            h(
              'div',
              {
                key: 'tl-gap-' + pIdx,
                className: 'fm-tl-turns-list fm-tl-ungrouped-gap',
                'data-tl-ungrouped-gap': String(pIdx),
              },
              gapItems.map(renderFlatTurnButton),
            ),
          )
        }
        const rawPhTurns = turnsByPhaseIdx[pIdx]
        let phTurns = rawPhTurns
        if (filterActive) {
          const headMatched = matchesPhaseQuery(ph, filterQuery)
          const matchedTurns = rawPhTurns.filter((t) => matchesTurnQuery(t, filterQuery))
          if (!headMatched && matchedTurns.length === 0) return
          phTurns = headMatched ? rawPhTurns : matchedTurns
        }
        const pt = ph.phaseType || 'implement'
        sameRun = pt === prevPt ? sameRun + 1 : 0
        prevPt = pt
        const isBarRight = sameRun % 2 === 1
        const ordText = formatTlOrd(ph.ordinal || pIdx + 1)
        const isOpen = filterActive ? true : expandedIds.has(ph.phaseId)
        const isReading = Boolean(activePhaseId && activePhaseId === ph.phaseId)
        const isUnloaded = ph.loaded === false
        const isHydrating = hydratingPhaseId === ph.phaseId
        const phPrimaryCount = countPrimaryDisplayTurns(rawPhTurns)
        const onCtx = onPhaseContextMenu
          ? (event) => {
              if (event && typeof event.preventDefault === 'function') event.preventDefault()
              if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              onPhaseContextMenu({
                phase: ph,
                source: 'timeline',
                isOpen,
                onToggleExpand: toggleExpand,
                x: event ? event.clientX : 200,
                y: event ? event.clientY : 160,
              })
            }
          : undefined
        const openRationale = onShowPhaseRationale
          ? (event) => {
              if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              const rect =
                event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
                  ? event.currentTarget.getBoundingClientRect()
                  : null
              onShowPhaseRationale({
                phase: ph,
                source: 'timeline',
                x: rect ? rect.left - 240 : event ? event.clientX : 200,
                y: rect ? rect.bottom + 6 : event ? event.clientY : 160,
                anchorRect: rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null,
              })
            }
          : null
        const handleRecapJump = () => {
          if (isUnloaded) {
            setHydratingPhaseId(ph.phaseId)
            const fn = onSelectChapter || onLoadEarlierChapter
            if (fn) {
              Promise.resolve(fn(ph)).finally(() => {
                setHydratingPhaseId((cur) => (cur === ph.phaseId ? null : cur))
              })
            } else {
              setHydratingPhaseId(null)
            }
            return
          }
          if (onSelectChapter) {
            onSelectChapter(ph)
            return
          }
          if (phTurns.length > 0 && onSelectTurn) onSelectTurn(phTurns[0])
        }
        bodyNodes.push(
          h(
            'div',
            {
              key: 'ch-' + ph.phaseId,
              className:
                `fm-tl-chapter fm-ph-type-${pt}` +
                (isBarRight ? ' is-bar-right' : '') +
                (isOpen ? ' is-open' : '') +
                (isReading ? ' is-reading' : ''),
              onContextMenu: onCtx,
            },
            h(
              'div',
              { className: 'fm-tl-ch-headbar' + (openRationale ? ' has-info' : '') },
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-tl-ch-head',
                  'data-tl-chapter-head': ph.phaseId,
                  onClick: () => toggleExpand(ph.phaseId),
                },
                h(
                  'div',
                  { className: 'fm-tl-ch-row1' },
                  renderTlChevSvg(h),
                  ordText ? h('span', { className: 'fm-phase-ord' }, ordText) : null,
                  h(
                    'div',
                    { className: 'fm-ph-title-group' },
                    h('span', { className: 'fm-tl-ch-title' }, ph.title18 || `阶段 ${ph.ordinal}`),
                    renderPhaseTypePill(h, pt),
                    ph.inherited ? h('span', { className: 'fm-ph-meta-tag is-inherited' }, 'Fork 继承') : null,
                    ph.boundaryLocked || ph.titleManual ? renderUserPencilSvg(h) : null,
                    ph.status === 'pivoted'
                      ? h('span', { className: 'fm-ph-status-pill is-pivoted' }, PHASE_STATUS_LABELS.pivoted)
                      : null,
                  ),
                  !isUnloaded && phPrimaryCount > 0
                    ? h('span', { className: 'fm-tl-ch-range' }, `${phPrimaryCount} 轮`)
                    : null,
                ),
                ph.oneLine36
                  ? h('div', { className: 'fm-tl-ch-row2' }, h('span', { className: 'fm-tl-ch-oneline' }, ph.oneLine36))
                  : null,
              ),
              openRationale
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-phase-icon-btn is-tl-info',
                      'data-tl-action': 'rationale',
                      title: '查看分块依据',
                      'aria-label': '查看分块依据',
                      onClick: openRationale,
                    },
                    infoCircleSvg(h),
                  )
                : null,
            ),
            h(
              'div',
              { className: 'fm-tl-ch-acc', 'aria-hidden': isOpen ? undefined : 'true' },
              h(
                'div',
                { className: 'fm-tl-ch-acc-inner' },
                !lazyClosedBody || isOpen || closingIds.has(ph.phaseId)
                  ? h(
                      'div',
                      { className: 'fm-tl-ch-body' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-tl-recap-card' + (isHydrating ? ' is-hydrating' : ''),
                          'data-tl-load-earlier': isUnloaded ? ph.phaseId : undefined,
                          'data-tl-recap-jump': ph.phaseId,
                          title: '点击跳转至本章主对话',
                          onClick: handleRecapJump,
                        },
                        h('span', { className: 'fm-tl-recap-arrow', 'aria-hidden': 'true' }, '↗'),
                        h('div', { className: 'fm-tl-recap-text' }, ph.recap200 || ph.oneLine36 || ''),
                      ),
                      phTurns.length > 0
                        ? h('div', { className: 'fm-tl-turns-list' }, phTurns.map(renderFlatTurnButton))
                        : isUnloaded && historySyncing
                          ? h('div', { className: 'fm-tl-syncing-note' }, '正在同步本章历史轮次…')
                          : null,
                    )
                  : null,
              ),
            ),
          ),
        )
      })

      const filteredTailTurns = filterActive
        ? browseTailTurns.filter((t) => matchesTurnQuery(t, filterQuery))
        : browseTailTurns
      if (filteredTailTurns.length > 0) {
        const ongoingOpen = filterActive ? true : expandedIds.has(ONGOING_GROUP_ID)
        const ongoingReading = activePhaseId === ONGOING_GROUP_ID
        const openTailPrimaryCount = countPrimaryDisplayTurns(filteredTailTurns)
        bodyNodes.push(
          h(
            'div',
            {
              key: 'ch-ongoing',
              className:
                'fm-tl-chapter is-ongoing' + (ongoingOpen ? ' is-open' : '') + (ongoingReading ? ' is-reading' : ''),
              'data-tl-ongoing': '1',
            },
            h(
              'div',
              { className: 'fm-tl-ch-headbar' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-tl-ch-head',
                  'data-tl-chapter-head': ONGOING_GROUP_ID,
                  onClick: () => toggleExpand(ONGOING_GROUP_ID),
                },
                h(
                  'div',
                  { className: 'fm-tl-ch-row1' },
                  renderTlChevSvg(h),
                  h('span', { className: 'fm-tl-ongoing-dot', 'aria-hidden': 'true' }),
                  h('span', { className: 'fm-tl-ch-title' }, '进行中'),
                  openTailPrimaryCount > 0
                    ? h('span', { className: 'fm-tl-ch-range' }, `${openTailPrimaryCount} 轮`)
                    : null,
                ),
                h(
                  'div',
                  { className: 'fm-tl-ch-row2' },
                  h('span', { className: 'fm-tl-ch-oneline' }, '未闭合活跃对话 · 完成后可点击「增量检测」'),
                ),
              ),
            ),
            h(
              'div',
              { className: 'fm-tl-ch-acc', 'aria-hidden': ongoingOpen ? undefined : 'true' },
              h(
                'div',
                { className: 'fm-tl-ch-acc-inner' },
                !lazyClosedBody || ongoingOpen || closingIds.has(ONGOING_GROUP_ID)
                  ? h(
                      'div',
                      { className: 'fm-tl-ch-body' },
                      h('div', { className: 'fm-tl-turns-list' }, filteredTailTurns.map(renderFlatTurnButton)),
                    )
                  : null,
              ),
            ),
          ),
        )
      }
      if (filterActive && bodyNodes.length === 0) {
        bodyNodes.push(h('div', { key: 'filter-empty', className: 'fm-ai-timeline-empty' }, '没有匹配的章节或轮次'))
      }
    } else {
      // No closed phases yet: immediate 0-Token 22-char list + light organize hint
      const ungroupedTurns = filterActive ? turns.filter((t) => matchesTurnQuery(t, filterQuery)) : turns
      bodyNodes = [
        !filterActive
          ? h(
              'div',
              { key: 'empty-hint', className: 'fm-tl-org-banner is-hint' },
              h(
                'div',
                { className: 'fm-tl-org-text' },
                staleLegacyCount > 0
                  ? '轮次定位已升级，已自动忽略旧版章节缓存；请点击重新整理划分章节。'
                  : '当前全部轮次处于「进行中」（未压缩轮次自动前 22 字截断）。',
              ),
              onOpenOrganize
                ? h(
                    'button',
                    { type: 'button', className: 'fm-phase-btn is-primary', onClick: onOpenOrganize },
                    '整理历史并划分章节',
                  )
                : null,
            )
          : null,
        ungroupedTurns.length === 0
          ? h(
              'div',
              { key: 'empty', className: 'fm-ai-timeline-empty' },
              filterActive ? '没有匹配的章节或轮次' : '当前会话暂无可回溯的对话轮次',
            )
          : h('div', { key: 'flat-list', className: 'fm-tl-turns-list' }, ungroupedTurns.map(renderFlatTurnButton)),
      ]
    }

    const dockVisible = Boolean(editMode && editDraft)
    const editPlan = dockVisible ? buildEditCommitPlan(editDraft) : null
    const anyEditDirty = Boolean(dockVisible && (editDraft.dirtyCuts || editDraft.dirtyTitles))
    const editConfirmLabel = !anyEditDirty ? '完成' : editPlan && editPlan.needsAi ? '确认并生成' : '确认保存'

    return h(
      'div',
      {
        className: 'fm-ai-timeline-shell' + (drawerMode ? ' is-drawer-shell' : ''),
        'data-fm-ai-timeline': '1',
      },
      h(
        'div',
        { className: 'fm-tl-topbar' + (drawerMode ? ' is-drawer' : '') },
        h(
          'div',
          { className: 'fm-tl-topbar-left' },
          h('span', null, leftSummary),
          drawerMode
            ? h(
                'span',
                { className: 'fm-tl-mode-badge' + (editMode ? ' is-edit' : '') },
                editMode ? '编辑' : drawerLayout === 'docked' ? '并排' : '浮层',
              )
            : null,
        ),
        rightControls ? h('div', { className: 'fm-tl-topbar-right' }, rightControls) : null,
      ),
      drawerMode && drawerSecondaryActions && drawerSecondaryActions.length > 0
        ? h('div', { className: 'fm-tl-drawer-actions' }, drawerSecondaryActions)
        : null,
      renderFilterBar(),
      h(
        'div',
        {
          className: 'fm-ai-timeline' + (editMode ? ' is-edit-mode' : ''),
          ref: listRef,
          role: 'list',
          'aria-label': '对话时间线',
          onPointerEnter: () => {
            pointerInsideRef.current = true
          },
          onPointerLeave: () => {
            pointerInsideRef.current = false
          },
        },
        orgBanner,
        bodyNodes,
      ),
      renderDrawerFooter(),
      h(
        'div',
        {
          className: 'fm-ed-dock' + (dockVisible ? ' is-visible' : ''),
          'data-tl-edit-dock': dockVisible ? '1' : '0',
          'aria-hidden': dockVisible ? undefined : 'true',
        },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-ed-dock-btn' + (undoStack.length === 0 ? ' is-hidden' : ''),
            'data-tl-action': 'undo-edit',
            tabIndex: dockVisible && undoStack.length > 0 ? 0 : -1,
            onClick: undoEdit,
          },
          '撤销',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-ed-dock-btn',
            'data-tl-action': 'cancel-edit',
            tabIndex: dockVisible ? 0 : -1,
            onClick: cancelEdit,
          },
          '取消',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-ed-dock-btn is-confirm' + (editPlan && editPlan.needsAi ? ' is-ai' : ''),
            'data-tl-action': 'confirm-edit',
            tabIndex: dockVisible ? 0 : -1,
            onClick: confirmEdit,
          },
          editConfirmLabel,
        ),
      ),
    )
  }

  const MemoTimelineView =
    React && typeof React.memo === 'function' ? React.memo(TimelineView, sameTimelineViewProps) : TimelineView

  return { TimelineView: MemoTimelineView }
}

/**
 * Pure Scheme-A adaptive Bookmark Drawer layout, spine tick geometry,
 * Scrollspy anchor resolver, and lightweight collapsed BookmarkSpine view.
 *
 * Layer 2 (ai): zero module-level mutable state.
 */
import { PHASE_TYPES, countPhasePrimaryTurns, countPrimaryDisplayTurns } from './phase-editor.js'

export const BOOKMARK_DOCK_BREAKPOINT = 660
export const BOOKMARK_DRAWER_DEFAULT_W = 276
export const BOOKMARK_DRAWER_MIN_W = 236
export const BOOKMARK_DRAWER_MAX_W = 420
export const BOOKMARK_DRAWER_EDIT_MAX_W = 440
export const BOOKMARK_SPINE_ONGOING_ID = '__ongoing__'

const SPINE_TICK_MIN_H = 10
const SPINE_TICK_MAX_H = 32
const SPINE_TICK_STACK_MAX_H = 240
const SPINE_CALLOUT_GAP_PX = 8
const SPINE_CALLOUT_MARGIN_PX = 8
const SPINE_CALLOUT_EST_W = 264
const SPINE_CALLOUT_EST_H = 116
const SPINE_HOVER_W = 24

function phasesHaveSeqRanges(phaseList) {
  return (
    phaseList.length > 0 &&
    phaseList.every((p) => Number(p && p.startSeq) > 0 && Number(p.endSeq) >= Number(p.startSeq))
  )
}

function getOngoingTailInfo(phaseList, turnList) {
  if (phaseList.length === 0) return { count: 0, rawCount: 0, lastTurn: 0, lastClosedEnd: 0, lastClosedEndSeq: 0 }
  const lastClosedEnd = phaseList.reduce((m, p) => Math.max(m, Number(p && p.endTurn) || 0), 0)
  const lastClosedEndSeq = phaseList.reduce((m, p) => Math.max(m, Number(p && p.endSeq) || 0), 0)
  const useSeq = phasesHaveSeqRanges(phaseList) && turnList.some((t) => Number(t && (t.endSeq || t.seq)) > 0)
  let maxTurn = 0
  const tailTurns = []
  for (const t of turnList) {
    const tn = Number(t && t.turn) || 0
    if (tn > maxTurn) maxTurn = tn
    if (useSeq) {
      const ts = Number(t && (t.endSeq || t.seq)) || 0
      if (ts > lastClosedEndSeq) tailTurns.push(t)
    } else if (tn > lastClosedEnd) {
      tailTurns.push(t)
    }
  }
  const turnDiff = maxTurn > lastClosedEnd ? maxTurn - lastClosedEnd : 0
  const rawCount = Math.max(tailTurns.length, turnDiff)
  const count = tailTurns.length > 0 ? countPrimaryDisplayTurns(tailTurns) : turnDiff
  return { count, rawCount, lastTurn: maxTurn, lastClosedEnd, lastClosedEndSeq }
}

export function clampBookmarkDrawerWidth(rawWidth, workspaceWidth) {
  const numeric = Number(rawWidth)
  const base = Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : BOOKMARK_DRAWER_DEFAULT_W
  const ws = Number(workspaceWidth)
  const maxByWorkspace = Number.isFinite(ws) && ws > 0 ? Math.floor(ws * 0.52) : BOOKMARK_DRAWER_MAX_W
  const upper = Math.max(BOOKMARK_DRAWER_MIN_W, Math.min(BOOKMARK_DRAWER_MAX_W, maxByWorkspace))
  return Math.max(BOOKMARK_DRAWER_MIN_W, Math.min(upper, base))
}

export function resolveBookmarkDrawerLayout(opts) {
  const input = opts && typeof opts === 'object' ? opts : {}
  const workspaceWidth = Math.max(0, Number(input.workspaceWidth) || 0)
  const visible = Boolean(input.drawerOpen)
  const drawerClosing = Boolean(input.drawerClosing)
  const editMode = Boolean(input.editMode)
  const hasContent = input.hasContent !== false
  const mode = workspaceWidth >= BOOKMARK_DOCK_BREAKPOINT ? 'docked' : 'overlay'
  const clampedW = clampBookmarkDrawerWidth(input.drawerWidth, workspaceWidth)
  const editExpanded = Boolean(visible && editMode)
  let widthPx = clampedW
  let widthCss = `${clampedW}px`
  if (mode === 'docked') {
    if (editExpanded) {
      const editMax = workspaceWidth > 0 ? Math.floor(workspaceWidth * 0.58) : BOOKMARK_DRAWER_EDIT_MAX_W
      widthPx = Math.max(BOOKMARK_DRAWER_MIN_W, Math.min(BOOKMARK_DRAWER_EDIT_MAX_W, editMax))
    }
    widthCss = `${widthPx}px`
  } else {
    widthCss = editExpanded ? '100%' : `min(${clampedW}px, calc(100% - 34px))`
  }
  const showScrim = Boolean(visible && mode === 'overlay')
  const showSplitter = Boolean(visible && mode === 'docked' && !editExpanded)
  // Visual spine waits until the closing slide finishes (prevents Glass see-through overlap),
  // while the 22px flow left inset applies immediately on close and stays constant across
  // overlay toggles so closing/toggling never causes a second horizontal shift or reflow.
  const spineVisible = Boolean(!visible && !drawerClosing && hasContent)
  const spineInsetReserved = Boolean(hasContent && !(mode === 'docked' && visible))
  const flowBaseLeftPx = spineInsetReserved ? 22 : 10
  return {
    mode,
    visible,
    widthPx,
    widthCss,
    editExpanded,
    showScrim,
    showSplitter,
    spineVisible,
    spineInsetReserved,
    flowBaseLeftPx,
  }
}

export function computeSpineTicks(phases, turns, activePhaseId, phaseChaptersEnabled = true) {
  if (phaseChaptersEnabled === false) {
    return { ticks: [], hasOngoing: false }
  }
  const phaseList = Array.isArray(phases) ? phases.filter((p) => p && p.phaseId) : []
  const turnList = Array.isArray(turns) ? turns : []
  const activeId = String(activePhaseId || '')
  const tailInfo = getOngoingTailInfo(phaseList, turnList)
  const ongoingCount = tailInfo.count
  const hasOngoing = tailInfo.rawCount > 0

  if (phaseList.length === 0) {
    return { ticks: [], hasOngoing: false }
  }

  let totalChapterTurns = 0
  const displayCounts = []
  const heightWeights = phaseList.map((p) => {
    const start = Math.max(1, Number(p.startTurn) || 1)
    const end = Math.max(start, Number(p.endTurn) || start)
    const spanCount = Math.max(1, end - start + 1)
    const isLoaded = p.loaded !== false
    const displayCount = !isLoaded ? 0 : turnList.length > 0 ? countPhasePrimaryTurns(p, turnList) : spanCount
    const weight = isLoaded && turnList.length > 0 ? Math.max(1, displayCount) : spanCount
    displayCounts.push(displayCount)
    totalChapterTurns += weight
    return weight
  })

  const rawHeights = heightWeights.map((count) => {
    const ratio = totalChapterTurns > 0 ? count / totalChapterTurns : 1 / phaseList.length
    const scaled = Math.round(SPINE_TICK_MIN_H + ratio * (SPINE_TICK_MAX_H - SPINE_TICK_MIN_H) * 2.2)
    return Math.max(SPINE_TICK_MIN_H, Math.min(SPINE_TICK_MAX_H, scaled))
  })
  const rawSum = rawHeights.reduce((a, b) => a + b, 0)
  const cap = hasOngoing ? SPINE_TICK_STACK_MAX_H - 10 : SPINE_TICK_STACK_MAX_H
  const factor = rawSum > cap && rawSum > 0 ? cap / rawSum : 1

  const ticks = phaseList.map((phase, idx) => {
    const meta = PHASE_TYPES[phase.phaseType] || PHASE_TYPES.implement
    const heightPx = Math.max(4, Math.floor(rawHeights[idx] * factor))
    return {
      id: String(phase.phaseId),
      ordinal: Number(phase.ordinal) || idx + 1,
      title18: String(phase.title18 || '未命名阶段'),
      oneLine36: String(phase.oneLine36 || ''),
      phaseType: meta.key,
      typeLabel: meta.label,
      turnCount: displayCounts[idx],
      loaded: phase.loaded !== false,
      isReading: activeId === String(phase.phaseId),
      isOngoing: false,
      heightPx,
      phase,
    }
  })

  if (hasOngoing) {
    ticks.push({
      id: BOOKMARK_SPINE_ONGOING_ID,
      ordinal: 0,
      title18: '进行中',
      oneLine36: ongoingCount > 0 ? `最近 ${ongoingCount} 轮未闭合对话` : '未闭合活跃对话',
      phaseType: 'ongoing',
      typeLabel: '进行中',
      turnCount: ongoingCount,
      loaded: true,
      isReading: activeId === BOOKMARK_SPINE_ONGOING_ID,
      isOngoing: true,
      heightPx: 8,
      phase: null,
    })
  }

  return { ticks, hasOngoing }
}

export function resolveReadingAnchor({ stickyPhaseId, visibleRows, phases, turns, atBottom = false }) {
  const rows = Array.isArray(visibleRows) ? visibleRows : []
  const phaseList = Array.isArray(phases) ? phases.filter((p) => p && p.phaseId) : []
  const turnList = Array.isArray(turns) ? turns : []
  const tailInfo = getOngoingTailInfo(phaseList, turnList)

  if (atBottom === true && phaseList.length > 0) {
    if (tailInfo.rawCount > 0) {
      return { activePhaseId: BOOKMARK_SPINE_ONGOING_ID, activeTurn: tailInfo.lastTurn }
    }
    const lastPhase = phaseList[phaseList.length - 1]
    return {
      activePhaseId: String(lastPhase.phaseId),
      activeTurn: tailInfo.lastTurn || Number(lastPhase.endTurn) || 0,
    }
  }

  const firstRow =
    rows.find((r) => r && (r.ownerPhaseId || Number(r.seq) > 0 || Number(r.turn) > 0)) ||
    rows.find((r) => r && r.rowKey) ||
    null

  const rowSeq = Number(firstRow && firstRow.seq) || 0
  let activeTurn = 0
  if (firstRow) {
    if (rowSeq > 0 && turnList.length > 0) {
      const hitBySeq = turnList.find((t) => {
        const ts = Number(t && (t.startSeq || t.seq)) || 0
        const te = Number(t && (t.endSeq || t.seq)) || 0
        return ts > 0 && te >= ts && rowSeq >= ts && rowSeq <= te
      })
      if (hitBySeq && Number(hitBySeq.turn) > 0) activeTurn = Number(hitBySeq.turn)
    }
    if (!activeTurn && firstRow.rowKey && turnList.length > 0) {
      const hitTurn = turnList.find((t) => t && t.anchorKey === firstRow.rowKey)
      if (hitTurn && Number(hitTurn.turn) > 0) activeTurn = Number(hitTurn.turn)
    }
    if (!activeTurn) {
      const rowTurn = Number(firstRow.turn) || 0
      if (rowTurn > 0) activeTurn = rowTurn
    }
  }

  let activePhaseId = stickyPhaseId ? String(stickyPhaseId) : ''
  if (!activePhaseId && firstRow) {
    if (firstRow.ownerPhaseId) {
      activePhaseId = String(firstRow.ownerPhaseId)
    } else if (rowSeq > 0 && phasesHaveSeqRanges(phaseList)) {
      const matchedBySeq = phaseList.find((p) => rowSeq >= Number(p.startSeq) && rowSeq <= Number(p.endSeq))
      if (matchedBySeq) {
        activePhaseId = String(matchedBySeq.phaseId)
      } else if (rowSeq > tailInfo.lastClosedEndSeq) {
        activePhaseId = BOOKMARK_SPINE_ONGOING_ID
      }
    } else if (activeTurn > 0 && phaseList.length > 0) {
      const matched = phaseList.find(
        (p) => activeTurn >= (Number(p.startTurn) || 0) && activeTurn <= (Number(p.endTurn) || 0),
      )
      if (matched) {
        activePhaseId = String(matched.phaseId)
      } else if (activeTurn > tailInfo.lastClosedEnd) {
        activePhaseId = BOOKMARK_SPINE_ONGOING_ID
      }
    }
  }

  return { activePhaseId, activeTurn }
}

export function computeSpineCalloutPlacement({ tickRect, viewportWidth, viewportHeight, calloutWidth, calloutHeight }) {
  const rect = tickRect && typeof tickRect === 'object' ? tickRect : { left: 6, right: 24, top: 120, height: 16 }
  const vw = Number(viewportWidth) > 0 ? Number(viewportWidth) : 0
  const vh = Math.max(120, Number(viewportHeight) || 720)
  const cw = Math.max(120, Number(calloutWidth) || SPINE_CALLOUT_EST_W)
  const ch = Math.max(48, Number(calloutHeight) || SPINE_CALLOUT_EST_H)
  let left = Math.round((Number(rect.right) || 24) + SPINE_CALLOUT_GAP_PX)
  if (vw > 0 && left + cw + SPINE_CALLOUT_MARGIN_PX > vw) {
    const flipped = Math.round((Number(rect.left) || 0) - cw - SPINE_CALLOUT_GAP_PX)
    if (flipped >= SPINE_CALLOUT_MARGIN_PX) {
      left = flipped
    } else {
      left = Math.max(SPINE_CALLOUT_MARGIN_PX, vw - cw - SPINE_CALLOUT_MARGIN_PX)
    }
  }
  const centerY = (Number(rect.top) || 0) + (Number(rect.height) || 16) / 2
  const idealTop = Math.round(centerY - ch / 2)
  const maxTop = Math.max(SPINE_CALLOUT_MARGIN_PX, vh - ch - SPINE_CALLOUT_MARGIN_PX)
  const top = Math.max(SPINE_CALLOUT_MARGIN_PX, Math.min(maxTop, idealTop))
  return { left, top }
}

export function renderBookmarkSpineCallout(h, hoverState) {
  if (!hoverState || !hoverState.tick) return null
  const tick = hoverState.tick
  return h(
    'div',
    {
      className: 'fm-bm-callout' + (tick.isOngoing ? ' is-ongoing' : ` fm-ph-type-${tick.phaseType}`),
      'data-bm-callout': tick.id,
      style: { left: hoverState.left + 'px', top: hoverState.top + 'px' },
      'aria-hidden': 'true',
    },
    h(
      'div',
      { className: 'fm-bm-callout-head' },
      !tick.isOngoing ? h('span', { className: 'fm-bm-callout-ord' }, String(tick.ordinal).padStart(2, '0')) : null,
      h('span', { className: 'fm-bm-callout-title' }, tick.title18),
      h(
        'span',
        {
          className: 'fm-ph-pill ' + (tick.isOngoing ? 'fm-ph-type-polish' : `fm-ph-type-${tick.phaseType}`),
        },
        tick.typeLabel,
      ),
    ),
    tick.oneLine36 ? h('div', { className: 'fm-bm-callout-sub' }, tick.oneLine36) : null,
    h(
      'div',
      { className: 'fm-bm-callout-foot' },
      h(
        'span',
        null,
        (tick.loaded !== false && tick.turnCount > 0 ? `${tick.turnCount} 轮 · ` : '') +
          (tick.isOngoing ? '点击直达最新（点顶部书签展开大纲）' : '点击直达本章（点顶部书签展开大纲）'),
      ),
    ),
  )
}

export function sameSpineCallout(a, b) {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if ((a.winId || '') !== (b.winId || '')) return false
  if (Number(a.left) !== Number(b.left) || Number(a.top) !== Number(b.top)) return false
  const ta = a.tick
  const tb = b.tick
  if (ta === tb) return true
  if (!ta || !tb || typeof ta !== 'object' || typeof tb !== 'object') return false
  return (
    ta.id === tb.id &&
    ta.ordinal === tb.ordinal &&
    ta.title18 === tb.title18 &&
    ta.oneLine36 === tb.oneLine36 &&
    ta.phaseType === tb.phaseType &&
    ta.typeLabel === tb.typeLabel &&
    ta.turnCount === tb.turnCount &&
    ta.loaded === tb.loaded &&
    ta.isOngoing === tb.isOngoing
  )
}

export function createSpineCalloutStore() {
  let current = null
  const listeners = new Set()
  const emit = () => {
    for (const listener of Array.from(listeners)) {
      try {
        listener()
      } catch {
        /* Isolate subscriber errors. */
      }
    }
  }
  return {
    get: () => current,
    subscribe: (listener) => {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set: (next) => {
      const resolvedRaw = typeof next === 'function' ? next(current) : next
      const resolved = resolvedRaw && resolvedRaw.tick ? resolvedRaw : null
      if (sameSpineCallout(current, resolved)) return
      current = resolved
      emit()
    },
    clear: () => {
      if (!current) return
      current = null
      emit()
    },
    dispose: () => {
      current = null
      listeners.clear()
    },
  }
}

export function createBookmarkSpineCalloutHost({ h, React, store }) {
  const useSync = React && typeof React.useSyncExternalStore === 'function'
  function BookmarkSpineCalloutHost(props) {
    const hidden = Boolean(props && props.hidden)
    let callout = store ? store.get() : null
    if (store && useSync) {
      callout = React.useSyncExternalStore(store.subscribe, store.get)
    } else if (store && React && typeof React.useState === 'function' && typeof React.useEffect === 'function') {
      const [val, setVal] = React.useState(() => store.get())
      React.useEffect(() => {
        setVal(store.get())
        return store.subscribe(() => setVal(store.get()))
      }, [store])
      callout = val
    }
    if (hidden || !callout) return null
    return renderBookmarkSpineCallout(h, callout)
  }
  return { BookmarkSpineCalloutHost }
}

export function sameBookmarkSpineProps(prev, next) {
  if (prev === next) return true
  if (!prev || !next) return false
  return (
    prev.phases === next.phases &&
    prev.turns === next.turns &&
    prev.activePhaseId === next.activePhaseId &&
    prev.phaseChaptersEnabled === next.phaseChaptersEnabled &&
    prev.hydratingPhaseId === next.hydratingPhaseId &&
    prev.calloutHoisted === next.calloutHoisted &&
    sameSpineCallout(prev.hoverState, next.hoverState) &&
    prev.onHoverChange === next.onHoverChange &&
    prev.onPrewarmDrawer === next.onPrewarmDrawer &&
    prev.onOpenDrawer === next.onOpenDrawer &&
    prev.onJumpChapter === next.onJumpChapter &&
    prev.onJumpOngoing === next.onJumpOngoing
  )
}

export function createBookmarkSpine({ h, React }) {
  let pointerPressActive = false
  function BookmarkSpine(props) {
    const phases = Array.isArray(props.phases) ? props.phases : []
    const turns = Array.isArray(props.turns) ? props.turns : []
    const activePhaseId = String(props.activePhaseId || '')
    const phaseChaptersEnabled = props.phaseChaptersEnabled !== false
    const hydratingPhaseId = String(props.hydratingPhaseId || '')
    const hoverState = props.hoverState || null
    const calloutHoisted = props.calloutHoisted === true
    const onHoverChange = typeof props.onHoverChange === 'function' ? props.onHoverChange : null
    const onOpenDrawer = typeof props.onOpenDrawer === 'function' ? props.onOpenDrawer : null
    const onPrewarmDrawer = typeof props.onPrewarmDrawer === 'function' ? props.onPrewarmDrawer : null
    const onJumpChapter = typeof props.onJumpChapter === 'function' ? props.onJumpChapter : null
    const onJumpOngoing = typeof props.onJumpOngoing === 'function' ? props.onJumpOngoing : null

    const { ticks } = computeSpineTicks(phases, turns, activePhaseId, phaseChaptersEnabled)

    const openCallout = (tick, ev) => {
      if (!onHoverChange) return
      const target = ev && ev.currentTarget
      const rect = target && typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null
      const spineEl = target && typeof target.closest === 'function' ? target.closest('.fm-bm-spine') : null
      const spineRect =
        spineEl && typeof spineEl.getBoundingClientRect === 'function' ? spineEl.getBoundingClientRect() : null
      const effectiveRect = rect
        ? {
            left: spineRect ? Math.min(Number(rect.left) || 0, Number(spineRect.left) || 0) : Number(rect.left) || 0,
            right: spineRect
              ? Math.max(Number(rect.right) || 0, (Number(spineRect.left) || 0) + SPINE_HOVER_W)
              : Number(rect.right) || SPINE_HOVER_W,
            top: Number(rect.top) || 0,
            height: Number(rect.height) || tick.heightPx,
          }
        : { left: 0, right: SPINE_HOVER_W, top: 180, height: tick.heightPx }
      const vw = typeof window !== 'undefined' && Number(window.innerWidth) > 0 ? window.innerWidth : 0
      const vh = typeof window !== 'undefined' && Number(window.innerHeight) > 0 ? window.innerHeight : 720
      const pos = computeSpineCalloutPlacement({
        tickRect: effectiveRect,
        viewportWidth: vw,
        viewportHeight: vh,
        calloutWidth: SPINE_CALLOUT_EST_W,
        calloutHeight: SPINE_CALLOUT_EST_H,
      })
      onHoverChange({ tick, left: pos.left, top: pos.top })
    }

    const closeCallout = () => {
      if (onHoverChange) onHoverChange(null)
    }

    const bookmarkGlyph = h(
      'svg',
      {
        width: 12,
        height: 12,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M3.5 2.5h9v11L8 10.7 3.5 13.5z' }),
    )

    return h(
      'div',
      {
        className: 'fm-bm-spine',
        'data-bm-spine': '1',
        onPointerEnter: () => {
          if (onPrewarmDrawer) onPrewarmDrawer()
        },
        onPointerDown: () => {
          pointerPressActive = true
        },
        onPointerUp: () => {
          pointerPressActive = false
        },
        onPointerCancel: () => {
          pointerPressActive = false
        },
        onPointerLeave: () => {
          pointerPressActive = false
          closeCallout()
        },
      },
      h(
        'button',
        {
          type: 'button',
          className: 'fm-bm-spine-open',
          'data-bm-action': 'open-drawer',
          title: '展开时间线书签大纲 ([)',
          'aria-label': '展开时间线书签大纲',
          onPointerEnter: closeCallout,
          onClick: (ev) => {
            pointerPressActive = false
            if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
            closeCallout()
            if (onOpenDrawer) onOpenDrawer()
          },
        },
        bookmarkGlyph,
      ),
      ticks.length > 0
        ? h(
            'div',
            { className: 'fm-bm-ticks', role: 'navigation', 'aria-label': '章节快捷跳转' },
            ticks.map((tick) => {
              const cls =
                'fm-bm-tick' +
                (tick.isOngoing ? ' is-ongoing' : ` fm-ph-type-${tick.phaseType}`) +
                (tick.isReading ? ' is-reading' : '') +
                (hydratingPhaseId && hydratingPhaseId === tick.id ? ' is-hydrating' : '')
              const label = tick.isOngoing
                ? tick.turnCount > 0
                  ? `进行中 · ${tick.turnCount} 轮（点击直达最新）`
                  : '进行中（点击直达最新）'
                : tick.loaded !== false && tick.turnCount > 0
                  ? `${String(tick.ordinal).padStart(2, '0')} · ${tick.title18}（${tick.turnCount} 轮，点击直达本章）`
                  : `${String(tick.ordinal).padStart(2, '0')} · ${tick.title18}（点击直达本章）`
              return h('button', {
                key: tick.id,
                type: 'button',
                className: cls,
                'data-bm-tick': tick.id,
                'data-phase-type': tick.phaseType,
                style: tick.isOngoing ? undefined : { height: tick.heightPx + 'px' },
                'aria-label': label,
                onPointerEnter: (ev) => openCallout(tick, ev),
                onPointerDown: () => {
                  pointerPressActive = true
                },
                onFocus: (ev) => {
                  if (pointerPressActive) return
                  const target = ev && ev.currentTarget
                  if (target && typeof target.matches === 'function') {
                    try {
                      if (!target.matches(':focus-visible')) return
                    } catch {
                      /* Minimal DOM stub without :focus-visible support */
                    }
                  }
                  openCallout(tick, ev)
                },
                onBlur: closeCallout,
                onClick: (ev) => {
                  pointerPressActive = false
                  if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
                  closeCallout()
                  if (tick.isOngoing) {
                    if (onJumpOngoing) onJumpOngoing()
                  } else if (onJumpChapter && tick.phase) {
                    onJumpChapter(tick.phase)
                  }
                },
              })
            }),
          )
        : null,
      !calloutHoisted ? renderBookmarkSpineCallout(h, hoverState) : null,
    )
  }

  const MemoBookmarkSpine =
    React && typeof React.memo === 'function' ? React.memo(BookmarkSpine, sameBookmarkSpineProps) : BookmarkSpine

  return { BookmarkSpine: MemoBookmarkSpine }
}

/**
 * Transposed Split-Table + Synchronized Horizontal Waterfall View
 * (`src/supervisor/workspace-schedule-transposed.js`).
 *
 * Layer 2 (`supervisor`), zero module-level mutable state.
 * - 3-level disclosure (`Date Summary Row -> Session/Chapter Block Row -> Child Messages`);
 * - Supports both `workspace` (16-color + custom hex) and `phase` color modes;
 * - Direct-DOM message-level hover scrubbing (zero React `setState` per `mousemove`);
 * - Pure CSS `background-image` vertical gridlines (`--fm-sched-tp-hrs`);
 * - Direct-DOM resizable split divider (`240px..560px`, `<= 55%` clamp);
 * - Pure-GPU WAAPI FLIP + Retracting Content Veil via `workspace-schedule-transposed-motion.js`.
 */
import {
  computeDurationStats,
  computeVisibleStretchLabels,
  formatDurationLabel,
  formatMinuteHHMM,
  formatShortMD,
  formatWeekdayZh,
  getWeekdayOfIso,
  makeFallbackMessage,
  matchMessageSegment,
  resolveActiveMessagesAt,
  resolveBlockLabelPair,
  resolveBlockSessionLabel,
  resolveWsColorCss,
  scrubHighlightKey,
} from './workspace-schedule-model.js'
import { renderSwapLabel } from './workspace-schedule-kit.js'
import { MAX_TRANSPOSED_TABLE_WIDTH, MIN_TRANSPOSED_TABLE_WIDTH } from './workspace-schedule-state.js'
import {
  TP_STICKY_HEAD_HEIGHT_PX,
  cancelTrackedAnimations,
  captureTransposedSnapshot,
  clearRetractVeil,
  computePrePaintScrollTop,
  escapeAttrValue,
  playTransposedArrivalGlide,
  playTransposedMotion,
} from './workspace-schedule-transposed-motion.js'

const DOUBLE_CLICK_MS = 380
const MIN_STRETCH_LABEL_GAP_PCT = 5.5

export function getEffectiveTableWidth(tableWidth, stageWidth, containerWidth) {
  const refW = containerWidth > 0 ? containerWidth : stageWidth > 0 ? stageWidth : 1000
  const maxAllowed = Math.min(MAX_TRANSPOSED_TABLE_WIDTH, Math.max(MIN_TRANSPOSED_TABLE_WIDTH, Math.floor(refW * 0.55)))
  return Math.max(MIN_TRANSPOSED_TABLE_WIDTH, Math.min(maxAllowed, Math.round(tableWidth)))
}

function computeTrackScrubAt(trackEl, clientX, axis, blocks) {
  if (!trackEl) return { relX: 0, hoverMin: axis.startMinBound, hits: [] }
  const rect = trackEl.getBoundingClientRect()
  const relX = Math.max(0, Math.min(rect.width, clientX - rect.left))
  const ratio = rect.width > 0 ? relX / rect.width : 0
  const hoverMin = axis.startMinBound + ratio * axis.totalMin
  const tolMin = rect.width > 0 ? (4 / rect.width) * axis.totalMin : 3
  const hits = resolveActiveMessagesAt(blocks, hoverMin, tolMin, {
    startMin: axis.startMinBound,
    endMin: axis.endMinBound,
  })
  return { relX, hoverMin, hits }
}

function clearTrackScrubVisuals(trackEl, lineEl, hideScrubTip) {
  if (trackEl) trackEl.classList.remove('has-hit')
  if (lineEl) lineEl.style.display = 'none'
  if (typeof hideScrubTip === 'function') hideScrubTip()
}

function resolveBlockBarColors(block, colorMode, wsById, wsColorMap, colorTheme) {
  const ws = wsById.get(block.workspaceId) || { id: block.workspaceId, path: block.workspacePath }
  const wsCol = resolveWsColorCss(ws, wsColorMap, colorTheme)
  if (colorMode === 'phase') {
    const pt = block.phaseType || 'none'
    return {
      barCss: `var(--fm-sched-ph-${pt})`,
      bgCss: `var(--fm-sched-ph-${pt}-bg)`,
      textCss: wsCol.textCss,
      wsBarCss: wsCol.barCss,
    }
  }
  return {
    barCss: wsCol.barCss,
    bgCss: wsCol.bgCss,
    textCss: wsCol.textCss,
    wsBarCss: wsCol.barCss,
  }
}

export function createScheduleTransposedView({ h, React }) {
  const useIsomorphicLayoutEffect =
    typeof window !== 'undefined' && React.useLayoutEffect ? React.useLayoutEffect : React.useEffect

  function ScheduleTransposedView(props) {
    const {
      colorTheme = 'dark',
      colorMode = 'workspace',
      visibleDates = [],
      blocksByDay,
      wsById,
      wsColorMap = {},
      todayIso,
      focusedDate,
      startHour,
      endHour,
      showNight,
      showNowLine,
      nowMinutes,
      isWeekSpan,
      hiddenWeekdaySet,
      tempRevealedSet,
      showMessageBadge = true,
      blockLabelMode = 'session',
      trimmedQuery = '',
      selectedBlockId = '',
      selectedMsgIndex = 0,
      hasOpenOverlay = false,
      collapsedDays = {},
      expandedBlocks = {},
      searchCollapsedBlocks = {},
      scrubHighlights = {},
      tableWidth = 400,
      stageWidth = 0,
      scrollTarget = null,
      stageRef,
      scrubTipRef,
      gridAnimCls = '',
      onScrollCanvas,
      onProgrammaticScroll,
      onSuppressStageClick,
      onDismissOverlays,
      onCommitTableWidth,
      onToggleDayCollapse,
      onCollapseDayFromEmptyTrack,
      onToggleBlockExpand,
      onCollapseBlockFromEmptyTrack,
      onBatchToggleBlocks,
      onScrubClickHits,
      onRehideTempDate,
      onOpenBlockDetail,
      onOpenSessionChat,
      onEnterMsgTooltip,
      onMoveMsgTooltip,
      onClearMsgTooltip,
      now: nowProp,
    } = props

    const nowFn = typeof nowProp === 'function' ? nowProp : Date.now
    const shellRef = React.useRef(null)
    const scrollRef = React.useRef(null)
    const veilLayerRef = React.useRef(null)
    const resizeCleanupRef = React.useRef(null)
    const activeAnimsRef = React.useRef([])
    const veilCleanupRef = React.useRef(null)
    const pendingMotionRef = React.useRef(null)
    const lastScrollSeqRef = React.useRef(0)
    const lastTipSigRef = React.useRef('')
    const lastMultiClickRef = React.useRef({ id: '', ts: 0 })
    const [containerWidth, setContainerWidth] = React.useState(0)

    const hrs = Math.max(1, endHour - startHour)
    const startMinBound = startHour * 60
    const endMinBound = endHour * 60
    const totalMin = hrs * 60
    const nowPct = ((nowMinutes - startMinBound) / totalMin) * 100
    const axis = {
      hrs,
      startMinBound,
      endMinBound,
      totalMin,
      showNowLine,
      nowPct,
      headGridStyle: { gridTemplateColumns: `repeat(${hrs}, minmax(0, 1fr))` },
    }

    const effTableW = getEffectiveTableWidth(tableWidth, stageWidth, containerWidth)

    const captureMotion = (opts) => {
      pendingMotionRef.current = captureTransposedSnapshot(
        scrollRef.current,
        shellRef.current,
        opts,
        activeAnimsRef.current,
        veilLayerRef.current,
        veilCleanupRef,
      )
    }

    React.useEffect(() => {
      const el = scrollRef.current
      if (!el || typeof window === 'undefined') return undefined
      const sync = () => {
        const w = Math.round(el.clientWidth || 0)
        if (w > 0) setContainerWidth((prev) => (prev === w ? prev : w))
      }
      sync()
      if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(sync)
        ro.observe(el)
        return () => ro.disconnect()
      }
      window.addEventListener('resize', sync)
      return () => window.removeEventListener('resize', sync)
    }, [])

    React.useEffect(
      () => () => {
        if (resizeCleanupRef.current) resizeCleanupRef.current()
        cancelTrackedAnimations(activeAnimsRef.current)
        clearRetractVeil(veilLayerRef.current, veilCleanupRef)
        const tip = scrubTipRef && scrubTipRef.current
        if (tip) tip.classList.remove('is-show')
      },
      [scrubTipRef],
    )

    useIsomorphicLayoutEffect(() => {
      pendingMotionRef.current = null
      cancelTrackedAnimations(activeAnimsRef.current)
      clearRetractVeil(veilLayerRef.current, veilCleanupRef)
    }, [visibleDates.join(','), startHour, endHour, trimmedQuery])

    useIsomorphicLayoutEffect(() => {
      const scroller = scrollRef.current
      const shell = shellRef.current
      const veilLayer = veilLayerRef.current
      if (!scroller) return

      let jumpDist = 0
      let jumpDir = 1
      if (scrollTarget && scrollTarget.seq && scrollTarget.seq !== lastScrollSeqRef.current) {
        lastScrollSeqRef.current = scrollTarget.seq
        cancelTrackedAnimations(activeAnimsRef.current)
        let targetEl = null
        if (scrollTarget.blockId && scrollTarget.msgIdx && scrollTarget.msgIdx > 0) {
          targetEl = scroller.querySelector(
            `[data-fm-sched-tp-msg-bid="${escapeAttrValue(scrollTarget.blockId)}"][data-fm-sched-tp-msg-idx="${scrollTarget.msgIdx}"]`,
          )
        }
        if (!targetEl && scrollTarget.blockId) {
          targetEl = scroller.querySelector(`[data-fm-sched-tp-blk-row="${escapeAttrValue(scrollTarget.blockId)}"]`)
        }
        if (!targetEl && scrollTarget.dayIso) {
          targetEl = scroller.querySelector(
            `[data-fm-sched-tp-day="${escapeAttrValue(scrollTarget.dayIso)}"] > .fm-sched-tp-day-head`,
          )
        }
        if (targetEl && typeof targetEl.getBoundingClientRect === 'function') {
          const sr = scroller.getBoundingClientRect()
          const tr = targetEl.getBoundingClientRect()
          const viewH = sr.height || scroller.clientHeight || 600
          const maxScrollTop = Math.max(0, (scroller.scrollHeight || 0) - (scroller.clientHeight || viewH))
          const oldScrollTop = scroller.scrollTop || 0
          const nextTop = computePrePaintScrollTop({
            currentScrollTop: oldScrollTop,
            targetRelTop: tr.top - sr.top,
            targetHeight: tr.height || targetEl.offsetHeight || 33,
            viewportHeight: viewH,
            stickyHeadH: TP_STICKY_HEAD_HEIGHT_PX,
            maxScrollTop,
          })
          if (nextTop !== null) {
            if (typeof onProgrammaticScroll === 'function') onProgrammaticScroll(320)
            scroller.scrollTop = nextTop
            jumpDist = Math.abs(nextTop - oldScrollTop)
            jumpDir = nextTop >= oldScrollTop ? 1 : -1
          }
        }
      }

      const snap = pendingMotionRef.current
      if (snap) {
        pendingMotionRef.current = null
        playTransposedMotion(scroller, shell, veilLayer, snap, activeAnimsRef.current, veilCleanupRef)
      } else if (jumpDist >= 24) {
        playTransposedArrivalGlide(scroller, jumpDir, activeAnimsRef.current)
      }
    }, [collapsedDays, expandedBlocks, searchCollapsedBlocks, scrollTarget])

    const hideScrubTip = () => {
      lastTipSigRef.current = ''
      const tip = scrubTipRef && scrubTipRef.current
      if (tip) tip.classList.remove('is-show')
    }

    const showScrubTip = (iso, hoverMin, hits, ev, scopeBlock = null) => {
      const tip = scrubTipRef && scrubTipRef.current
      if (!tip || !hits || hits.length === 0 || typeof document === 'undefined') {
        hideScrubTip()
        return
      }
      const timeStr = formatMinuteHHMM(hoverMin)
      const scopeCol = scopeBlock ? resolveBlockBarColors(scopeBlock, colorMode, wsById, wsColorMap, colorTheme) : null
      const scopeLabelText = scopeBlock ? resolveBlockSessionLabel(scopeBlock) : ''
      const resolvedHits = hits.map((hit) => {
        const col = resolveBlockBarColors(hit.block, colorMode, wsById, wsColorMap, colorTheme)
        const label = scopeBlock ? '' : resolveBlockSessionLabel(hit.block)
        return { hit, col, label }
      })
      const sig = `${iso}|${colorMode}|${colorTheme}|${scopeBlock ? `${scopeBlock.id}:${scopeLabelText}` : ''}|${timeStr}|${resolvedHits
        .map(({ hit, col, label }) => `${hit.block.id}#${hit.msgIdx}:${hit.viaGap ? 1 : 0}:${label}:${col.barCss}`)
        .join(',')}`
      if (sig !== lastTipSigRef.current) {
        lastTipSigRef.current = sig
        const frag = document.createDocumentFragment()

        const head = document.createElement('div')
        head.className = 'fm-sched-scrub-tip-head'
        const leftSpan = document.createElement('span')
        leftSpan.className = 'fm-sched-scrub-tip-head-left'
        if (scopeBlock && scopeCol) {
          const titleSpan = document.createElement('span')
          titleSpan.className = 'fm-sched-scrub-tip-scope-title'
          titleSpan.style.color = scopeCol.textCss
          titleSpan.textContent = scopeLabelText
          const timePart = document.createElement('span')
          timePart.className = 'fm-sched-scrub-tip-scope-time'
          timePart.textContent = `· ${timeStr}`
          leftSpan.append(titleSpan, timePart)
        } else {
          leftSpan.textContent = `${iso} ${formatWeekdayZh(iso)} · ${timeStr}`
        }
        const rightSpan = document.createElement('span')
        rightSpan.className = 'fm-sched-scrub-tip-cnt'
        rightSpan.textContent = `${hits.length} 条活跃消息`
        head.append(leftSpan, rightSpan)
        frag.appendChild(head)

        const list = document.createElement('div')
        list.className = 'fm-sched-scrub-tip-list'
        for (const { hit, col, label } of resolvedHits) {
          const item = document.createElement('div')
          item.className = 'fm-sched-scrub-tip-item'

          const dot = document.createElement('span')
          dot.className = 'fm-sched-scrub-tip-dot'
          dot.style.background = col.barCss

          const body = document.createElement('div')
          body.className = 'fm-sched-scrub-tip-body'

          const meta = document.createElement('div')
          meta.className = 'fm-sched-scrub-tip-meta'
          if (!scopeBlock) {
            const sessSpan = document.createElement('span')
            sessSpan.className = 'fm-sched-scrub-tip-ws'
            sessSpan.style.color = col.textCss
            sessSpan.textContent = label
            meta.appendChild(sessSpan)
          }
          const tmSpan = document.createElement('span')
          tmSpan.textContent = `#${hit.msgIdx} · ${formatMinuteHHMM(hit.msg.startMin)}–${formatMinuteHHMM(Math.max(hit.msg.endMin || hit.msg.startMin + 5, hit.msg.startMin + 1))}`
          meta.appendChild(tmSpan)
          if (hit.viaGap) {
            const gapTag = document.createElement('span')
            gapTag.className = 'fm-sched-scrub-tip-gap'
            gapTag.textContent = '衔接中'
            meta.appendChild(gapTag)
          }

          const title = document.createElement('div')
          title.className = 'fm-sched-scrub-tip-title'
          title.textContent = hit.msg.userPreview || hit.block.title

          body.append(meta, title)
          item.append(dot, body)
          list.appendChild(item)
        }
        frag.appendChild(list)

        const hint = document.createElement('div')
        hint.className = 'fm-sched-scrub-tip-hint'
        hint.textContent = hits.length > 1 ? `点击展开并高亮这 ${hits.length} 条消息` : '点击展开并高亮定位此消息'
        frag.appendChild(hint)

        tip.replaceChildren(frag)
      }
      tip.classList.add('is-show')
      const stageRect =
        stageRef && stageRef.current && typeof stageRef.current.getBoundingClientRect === 'function'
          ? stageRef.current.getBoundingClientRect()
          : { left: 0, top: 0, width: 1000, height: 680 }
      const tipW = tip.offsetWidth || 320
      const tipH = tip.offsetHeight || 120
      const relX = ev.clientX - stageRect.left
      const relY = ev.clientY - stageRect.top
      let left = relX + 14
      if (left + tipW > stageRect.width - 10) left = Math.max(10, relX - tipW - 14)
      let top = relY + 14
      if (top + tipH > stageRect.height - 10) top = Math.max(10, relY - tipH - 12)
      tip.style.left = `${Math.round(left)}px`
      tip.style.top = `${Math.round(top)}px`
    }

    // Batch expand/collapse state across all visible multi-message blocks
    const multiBlockIds = []
    let openMultiCount = 0
    for (const iso of visibleDates) {
      const list = (blocksByDay && blocksByDay.get(iso)) || []
      for (const b of list) {
        if ((b.messages || []).length >= 2) {
          multiBlockIds.push(b.id)
          const searchHit = Boolean(
            trimmedQuery && (b.messages || []).some((m) => matchMessageSegment(m, trimmedQuery)),
          )
          const isOpen = Boolean(expandedBlocks[b.id]) || (searchHit && !searchCollapsedBlocks[b.id])
          if (isOpen) openMultiCount += 1
        }
      }
    }
    const allMultiOpen = multiBlockIds.length > 0 && openMultiCount === multiBlockIds.length

    const handleResizeStart = (ev) => {
      if (!ev || ev.button !== 0 || typeof window === 'undefined') return
      ev.preventDefault()
      ev.stopPropagation()
      if (resizeCleanupRef.current) resizeCleanupRef.current()
      cancelTrackedAnimations(activeAnimsRef.current)
      clearRetractVeil(veilLayerRef.current, veilCleanupRef)

      const shell = shellRef.current
      const scroller = scrollRef.current
      const handleEl = ev.currentTarget
      if (!shell || !scroller) return
      handleEl.classList.add('is-dragging')

      const startX = ev.clientX
      const origW = effTableW
      const curMainW = scroller.clientWidth || containerWidth || stageWidth || 1000
      const maxW = Math.min(
        MAX_TRANSPOSED_TABLE_WIDTH,
        Math.max(MIN_TRANSPOSED_TABLE_WIDTH, Math.floor(curMainW * 0.55)),
      )
      let curW = origW
      let moved = false

      const onMove = (moveEv) => {
        const dx = moveEv.clientX - startX
        if (!moved && Math.abs(dx) > 2) moved = true
        curW = Math.max(MIN_TRANSPOSED_TABLE_WIDTH, Math.min(maxW, Math.round(origW + dx)))
        shell.style.setProperty('--fm-sched-tp-cols', `${curW}px minmax(0, 1fr)`)
      }
      const cleanup = () => {
        handleEl.classList.remove('is-dragging')
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        window.removeEventListener('blur', onUp)
        if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null
      }
      const onUp = () => {
        if (moved) {
          if (typeof onSuppressStageClick === 'function') onSuppressStageClick(220)
          if (typeof onCommitTableWidth === 'function') onCommitTableWidth(curW)
        }
        cleanup()
      }
      resizeCleanupRef.current = cleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
      window.addEventListener('blur', onUp)
    }

    const headHours = []
    for (let i = 0; i < hrs; i += 1) {
      const hr = startHour + i
      const show = !showNight || hr % 2 === 0
      headHours.push(
        h(
          'div',
          { key: hr, className: 'fm-sched-tp-hcell' },
          show ? `${String(hr).padStart(2, '0')}${showNight ? '' : ':00'}` : '',
        ),
      )
    }

    const renderBlockGroup = (b, isToday) => {
      const msgs = Array.isArray(b.messages) ? b.messages : []
      const isMulti = msgs.length >= 2
      const singleMsg = !isMulti ? msgs[0] || makeFallbackMessage(b) : null
      const searchHit = Boolean(isMulti && trimmedQuery && msgs.some((m) => matchMessageSegment(m, trimmedQuery)))
      const isExpanded = isMulti && (Boolean(expandedBlocks[b.id]) || (searchHit && !searchCollapsedBlocks[b.id]))
      const isParentSelected = b.id === selectedBlockId && (!isMulti || selectedMsgIndex === 0)
      const selectedMsgForBlock = b.id === selectedBlockId ? selectedMsgIndex : 0
      const cols = resolveBlockBarColors(b, colorMode, wsById, wsColorMap, colorTheme)

      const inView = b.endMin > axis.startMinBound && b.startMin < axis.endMinBound
      const cS = Math.max(axis.startMinBound, b.startMin)
      const cE = Math.min(axis.endMinBound, b.endMin)
      const leftPct = ((cS - axis.startMinBound) / axis.totalMin) * 100
      const widthPct = Math.max(0.9, ((cE - cS) / axis.totalMin) * 100)

      const isParentScrubHl = Boolean(scrubHighlights[scrubHighlightKey(b.id, 0)])
      const parentRowCls = ['fm-sched-tp-row']
      if (isExpanded) parentRowCls.push('is-blk-expanded')
      if (isParentSelected) parentRowCls.push('is-selected')
      if (isParentScrubHl) parentRowCls.push('is-scrub-hl')

      const evStyle = {
        '--fm-sched-ev-bar': cols.barCss,
        '--fm-sched-ev-bg': cols.bgCss,
        '--fm-sched-ev-text': cols.textCss,
      }

      const handleMultiTrackMove = (ev) => {
        if (!isMulti) return
        const trackEl = ev.currentTarget
        const lineEl = trackEl ? trackEl.querySelector('.fm-sched-tp-scrub-line') : null
        if (isExpanded) {
          clearTrackScrubVisuals(trackEl, lineEl, hideScrubTip)
          return
        }
        const { relX, hoverMin, hits } = computeTrackScrubAt(trackEl, ev.clientX, axis, [b])
        if (hits.length > 0) {
          if (trackEl) trackEl.classList.add('has-hit')
          if (lineEl) {
            lineEl.style.display = 'block'
            lineEl.style.left = `${relX}px`
          }
          showScrubTip(b.date, hoverMin, hits, ev, b)
        } else {
          clearTrackScrubVisuals(trackEl, lineEl, hideScrubTip)
        }
      }

      const handleMultiTrackLeave = (ev) => {
        if (!isMulti) return
        const trackEl = ev.currentTarget
        const lineEl = trackEl ? trackEl.querySelector('.fm-sched-tp-scrub-line') : null
        clearTrackScrubVisuals(trackEl, lineEl, hideScrubTip)
      }

      const handleMultiTrackClick = (ev) => {
        if (!isMulti) return
        const trackEl = ev.currentTarget
        const lineEl = trackEl ? trackEl.querySelector('.fm-sched-tp-scrub-line') : null
        if (isExpanded) {
          ev.stopPropagation()
          if (hasOpenOverlay) {
            if (typeof onDismissOverlays === 'function') onDismissOverlays()
            return
          }
          captureMotion({ mode: 'collapse', anchorKey: `blk:${b.id}`, veilTarget: { kind: 'block', id: b.id } })
          if (typeof onCollapseBlockFromEmptyTrack === 'function') onCollapseBlockFromEmptyTrack(b)
          return
        }
        const { hits } = computeTrackScrubAt(trackEl, ev.clientX, axis, [b])
        if (hits.length === 0) return
        ev.stopPropagation()
        clearTrackScrubVisuals(trackEl, lineEl, hideScrubTip)
        captureMotion({ mode: 'expand', anchorKey: `blk:${b.id}`, veilTarget: null })
        if (typeof onScrubClickHits === 'function') onScrubClickHits(b.date, hits)
      }

      return h(
        'div',
        {
          key: b.id,
          className: `fm-sched-tp-blk-group${isExpanded ? ' is-expanded' : ''}`,
          'data-fm-sched-tp-blk': b.id,
          'data-fm-sched-tp-multi': isMulti ? '1' : '0',
        },
        h(
          'div',
          {
            className: parentRowCls.join(' '),
            style: evStyle,
            'data-fm-sched-tp-blk-row': b.id,
            'data-fm-sched-tp-flip': `blk:${b.id}`,
          },
          h(
            'div',
            {
              className: 'fm-sched-tp-cell-left',
              title: isMulti ? '单击展开/收起逐条消息，双击直达原会话' : undefined,
              onMouseEnter:
                !isMulti && singleMsg ? (ev) => onEnterMsgTooltip && onEnterMsgTooltip(b, singleMsg, ev) : undefined,
              onMouseMove: !isMulti && singleMsg ? (ev) => onMoveMsgTooltip && onMoveMsgTooltip(ev) : undefined,
              onMouseLeave: !isMulti && singleMsg ? () => onClearMsgTooltip && onClearMsgTooltip() : undefined,
              onClick: (ev) => {
                if (ev && ev.stopPropagation) ev.stopPropagation()
                if (isMulti) {
                  const nowTs = nowFn()
                  if (lastMultiClickRef.current.id === b.id && nowTs - lastMultiClickRef.current.ts < DOUBLE_CLICK_MS) {
                    lastMultiClickRef.current = { id: '', ts: 0 }
                    if (typeof onOpenSessionChat === 'function') onOpenSessionChat(b)
                    return
                  }
                  lastMultiClickRef.current = { id: b.id, ts: nowTs }
                  captureMotion({
                    mode: isExpanded ? 'collapse' : 'expand',
                    anchorKey: `blk:${b.id}`,
                    veilTarget: isExpanded ? { kind: 'block', id: b.id } : null,
                  })
                  if (typeof onToggleBlockExpand === 'function') onToggleBlockExpand(b, isExpanded)
                } else {
                  if (typeof onClearMsgTooltip === 'function') onClearMsgTooltip()
                  if (typeof onOpenBlockDetail === 'function') onOpenBlockDetail(b, ev, null, 0)
                }
              },
            },
            b.isLive ? h('span', { className: 'fm-sched-live-dot' }) : h('span', { className: 'fm-sched-tp-ws-dot' }),
            h('span', { className: 'fm-sched-tp-row-time' }, formatMinuteHHMM(b.startMin)),
            h(
              'span',
              { className: 'fm-sched-tp-row-mid' },
              h('span', { className: 'fm-sched-tp-row-title' }, b.title),
              isMulti
                ? h(
                    'span',
                    { className: 'fm-sched-tp-row-exp-meta' },
                    h('span', null, `–${formatMinuteHHMM(b.endMin)}`),
                    h(
                      'span',
                      { className: 'fm-sched-tp-row-exp-dur' },
                      formatDurationLabel(Math.max(1, b.endMin - b.startMin)),
                    ),
                  )
                : null,
            ),
            renderSwapLabel(h, resolveBlockLabelPair(b, blockLabelMode), 'fm-sched-tp-row-ws'),
            b.partTotal > 1 ? h('span', { className: 'fm-sched-tp-part-pill' }, `${b.partIdx}/${b.partTotal}`) : null,
            isMulti
              ? h(
                  'span',
                  { className: `fm-sched-tp-count-pill${!showMessageBadge && !isExpanded ? ' is-hidden-opt' : ''}` },
                  h('span', null, `${b.messageCount || msgs.length}条`),
                  h('span', { className: 'fm-sched-tp-count-chev' }, '▾'),
                )
              : null,
          ),
          h(
            'div',
            {
              className: 'fm-sched-tp-cell-right',
              onMouseMove: isMulti ? handleMultiTrackMove : undefined,
              onMouseLeave: isMulti ? handleMultiTrackLeave : undefined,
              onClick: isMulti ? handleMultiTrackClick : undefined,
            },
            isToday && axis.showNowLine
              ? h('div', { className: 'fm-sched-tp-now-v', style: { left: `${axis.nowPct}%` } })
              : null,
            inView
              ? h('div', {
                  className: 'fm-sched-tp-bar',
                  style: { left: `${leftPct}%`, width: `${widthPct}%` },
                  onMouseEnter:
                    !isMulti && singleMsg
                      ? (ev) => onEnterMsgTooltip && onEnterMsgTooltip(b, singleMsg, ev)
                      : undefined,
                  onMouseMove: !isMulti && singleMsg ? (ev) => onMoveMsgTooltip && onMoveMsgTooltip(ev) : undefined,
                  onMouseLeave: !isMulti && singleMsg ? () => onClearMsgTooltip && onClearMsgTooltip() : undefined,
                  onClick: !isMulti
                    ? (ev) => {
                        if (ev && ev.stopPropagation) ev.stopPropagation()
                        if (typeof onClearMsgTooltip === 'function') onClearMsgTooltip()
                        if (typeof onOpenBlockDetail === 'function') onOpenBlockDetail(b, ev, null, 0)
                      }
                    : undefined,
                })
              : null,
            isMulti ? h('div', { className: 'fm-sched-tp-scrub-line' }) : null,
          ),
        ),
        isMulti && isExpanded
          ? msgs.map((m, idx) => {
              const mIdx = m.index || idx + 1
              const mHit = Boolean(trimmedQuery && matchMessageSegment(m, trimmedQuery))
              const mEndRaw = Math.max(m.endMin || m.startMin + 5, m.startMin + 4)
              const ms = Math.max(axis.startMinBound, m.startMin)
              const me = Math.min(axis.endMinBound, mEndRaw)
              const mIn = m.startMin <= axis.endMinBound && mEndRaw >= axis.startMinBound
              const ml = ((ms - axis.startMinBound) / axis.totalMin) * 100
              const mw = Math.max(0.8, ((me - ms) / axis.totalMin) * 100)
              const isMsgSel = selectedMsgForBlock === mIdx
              const isMsgScrubHl = Boolean(scrubHighlights[scrubHighlightKey(b.id, mIdx)])
              const msgRowCls = ['fm-sched-tp-row', 'is-msg']
              if (mHit) msgRowCls.push('is-match')
              if (isMsgSel) msgRowCls.push('is-selected')
              if (isMsgScrubHl) msgRowCls.push('is-scrub-hl')
              const schedTag = m.isScheduled ? (m.triggerKind === 'webhook' ? '[Webhook]' : '[定时]') : ''

              return h(
                'div',
                {
                  key: `${b.id}#${mIdx}:${m.seq}`,
                  className: msgRowCls.join(' '),
                  style: evStyle,
                  'data-fm-sched-tp-msg-bid': b.id,
                  'data-fm-sched-tp-msg-idx': mIdx,
                  'data-fm-sched-tp-flip': `msg:${b.id}#${mIdx}`,
                },
                h(
                  'div',
                  {
                    className: 'fm-sched-tp-cell-left',
                    onMouseEnter: (ev) => onEnterMsgTooltip && onEnterMsgTooltip(b, m, ev),
                    onMouseMove: (ev) => onMoveMsgTooltip && onMoveMsgTooltip(ev),
                    onMouseLeave: () => onClearMsgTooltip && onClearMsgTooltip(),
                    onClick: (ev) => {
                      if (ev && ev.stopPropagation) ev.stopPropagation()
                      if (typeof onClearMsgTooltip === 'function') onClearMsgTooltip()
                      if (typeof onOpenBlockDetail === 'function') onOpenBlockDetail(b, ev, null, mIdx)
                    },
                  },
                  h('span', { className: 'fm-sched-tp-msg-idx', style: { color: cols.textCss } }, `#${mIdx}`),
                  h('span', { className: 'fm-sched-tp-row-time' }, formatMinuteHHMM(m.startMin)),
                  schedTag ? h('span', { className: 'fm-sched-tp-sched-tag' }, schedTag) : null,
                  h('span', { className: 'fm-sched-tp-row-title' }, m.userPreview || b.title),
                  m.foldedCount > 0
                    ? h(
                        'span',
                        { className: 'fm-sched-tp-wakeup-tag', title: `已折叠 ${m.foldedCount} 次系统/子任务唤醒` },
                        `+${m.foldedCount}唤醒`,
                      )
                    : null,
                ),
                h(
                  'div',
                  { className: 'fm-sched-tp-cell-right' },
                  isToday && axis.showNowLine
                    ? h('div', { className: 'fm-sched-tp-now-v', style: { left: `${axis.nowPct}%` } })
                    : null,
                  mIn
                    ? h('div', {
                        className: 'fm-sched-tp-msg-span',
                        style: { left: `${ml}%`, width: `${mw}%` },
                        onMouseEnter: (ev) => onEnterMsgTooltip && onEnterMsgTooltip(b, m, ev),
                        onMouseMove: (ev) => onMoveMsgTooltip && onMoveMsgTooltip(ev),
                        onMouseLeave: () => onClearMsgTooltip && onClearMsgTooltip(),
                        onClick: (ev) => {
                          if (ev && ev.stopPropagation) ev.stopPropagation()
                          if (typeof onClearMsgTooltip === 'function') onClearMsgTooltip()
                          if (typeof onOpenBlockDetail === 'function') onOpenBlockDetail(b, ev, null, mIdx)
                        },
                      })
                    : null,
                ),
              )
            })
          : null,
      )
    }

    const dayGroups = visibleDates.map((iso) => {
      const dow = getWeekdayOfIso(iso)
      const isTempRevealed = Boolean(
        isWeekSpan && hiddenWeekdaySet && hiddenWeekdaySet.has(dow) && tempRevealedSet && tempRevealedSet.has(iso),
      )
      const dayBlocks = (blocksByDay && blocksByDay.get(iso)) || []
      const isCollapsed = Boolean(collapsedDays[iso])
      const isToday = iso === todayIso
      const isWeekend = dow === 0 || dow === 6
      const wd = formatWeekdayZh(iso)
      const dayStats = computeDurationStats(dayBlocks)
      const stretchLabels = computeVisibleStretchLabels(
        dayBlocks,
        axis.startMinBound,
        axis.endMinBound,
        MIN_STRETCH_LABEL_GAP_PCT,
      )

      const headCls = ['fm-sched-tp-day-head']
      if (isWeekend) headCls.push('is-weekend')
      if (isToday) headCls.push('is-today')
      if (iso === focusedDate) headCls.push('is-focused')

      const handleDayTrackMove = (ev) => {
        const trackEl = ev.currentTarget
        const lineEl = trackEl ? trackEl.querySelector('.fm-sched-tp-scrub-line') : null
        if (!isCollapsed) {
          clearTrackScrubVisuals(trackEl, lineEl, hideScrubTip)
          return
        }
        const { relX, hoverMin, hits } = computeTrackScrubAt(trackEl, ev.clientX, axis, dayBlocks)
        if (hits.length > 0) {
          if (trackEl) trackEl.classList.add('has-hit')
          if (lineEl) {
            lineEl.style.display = 'block'
            lineEl.style.left = `${relX}px`
          }
          showScrubTip(iso, hoverMin, hits, ev)
        } else {
          clearTrackScrubVisuals(trackEl, lineEl, hideScrubTip)
        }
      }

      const handleDayTrackLeave = (ev) => {
        const trackEl = ev.currentTarget
        const lineEl = trackEl ? trackEl.querySelector('.fm-sched-tp-scrub-line') : null
        clearTrackScrubVisuals(trackEl, lineEl, hideScrubTip)
      }

      const handleDayTrackClick = (ev) => {
        const trackEl = ev.currentTarget
        const lineEl = trackEl ? trackEl.querySelector('.fm-sched-tp-scrub-line') : null
        if (!isCollapsed) {
          ev.stopPropagation()
          if (hasOpenOverlay) {
            if (typeof onDismissOverlays === 'function') onDismissOverlays()
            return
          }
          captureMotion({ mode: 'collapse', anchorKey: `day:${iso}`, veilTarget: { kind: 'day', id: iso } })
          if (typeof onCollapseDayFromEmptyTrack === 'function') onCollapseDayFromEmptyTrack(iso)
          return
        }
        const { hits } = computeTrackScrubAt(trackEl, ev.clientX, axis, dayBlocks)
        if (hits.length === 0) return
        ev.stopPropagation()
        clearTrackScrubVisuals(trackEl, lineEl, hideScrubTip)
        captureMotion({ mode: 'expand', anchorKey: `day:${iso}`, veilTarget: null })
        if (typeof onScrubClickHits === 'function') onScrubClickHits(iso, hits)
      }

      return h(
        'div',
        {
          key: iso,
          className: `fm-sched-tp-day-group${isCollapsed ? ' is-day-collapsed' : ''}`,
          'data-fm-sched-tp-day': iso,
        },
        h(
          'div',
          { className: headCls.join(' '), 'data-fm-sched-tp-flip': `day:${iso}` },
          h(
            'div',
            {
              className: 'fm-sched-tp-day-left',
              title: '点击展开/折叠当日会话',
              onClick: (ev) => {
                if (ev && ev.stopPropagation) ev.stopPropagation()
                captureMotion({
                  mode: isCollapsed ? 'expand' : 'collapse',
                  anchorKey: `day:${iso}`,
                  veilTarget: isCollapsed ? null : { kind: 'day', id: iso },
                })
                if (typeof onToggleDayCollapse === 'function') onToggleDayCollapse(iso)
              },
            },
            h(
              'div',
              { className: 'fm-sched-tp-day-id' },
              h('span', { className: 'fm-sched-tp-day-wd' }, isToday ? `今天 · ${wd}` : wd),
              h('span', { className: 'fm-sched-tp-day-md' }, formatShortMD(iso)),
              isTempRevealed
                ? h(
                    'span',
                    { className: 'fm-sched-temp-tag' },
                    h('span', null, '临时展开'),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-sched-temp-x',
                        title: '重新隐藏此日期',
                        'aria-label': '重新隐藏此日期',
                        onClick: (ev) => {
                          if (ev && ev.stopPropagation) ev.stopPropagation()
                          if (typeof onRehideTempDate === 'function') onRehideTempDate(iso)
                        },
                      },
                      '×',
                    ),
                  )
                : null,
            ),
            h(
              'div',
              { className: 'fm-sched-tp-day-right-meta' },
              h('span', { className: 'fm-sched-tp-day-collapsed-tag' }, '已折叠'),
              h(
                'span',
                { className: 'fm-sched-tp-day-stat' },
                `${dayStats.netMinutes > 0 ? formatDurationLabel(dayStats.netMinutes) : '0m'} · ${dayBlocks.length} 段`,
              ),
            ),
          ),
          h(
            'div',
            {
              className: 'fm-sched-tp-day-right',
              onMouseMove: handleDayTrackMove,
              onMouseLeave: handleDayTrackLeave,
              onClick: handleDayTrackClick,
            },
            dayBlocks
              .filter((b) => b.endMin > axis.startMinBound && b.startMin < axis.endMinBound)
              .map((b) => {
                const cols = resolveBlockBarColors(b, colorMode, wsById, wsColorMap, colorTheme)
                const s = Math.max(axis.startMinBound, b.startMin)
                const e = Math.min(axis.endMinBound, b.endMin)
                const l = ((s - axis.startMinBound) / axis.totalMin) * 100
                const w = Math.max(0.8, ((e - s) / axis.totalMin) * 100)
                return h('span', {
                  key: b.id,
                  className: 'fm-sched-tp-day-summary-seg',
                  style: { left: `${l}%`, width: `${w}%`, '--fm-sched-ev-bar': cols.barCss },
                })
              }),
            stretchLabels.map((st) =>
              h(
                'span',
                {
                  key: `${st.startMin}-${st.endMin}`,
                  className: 'fm-sched-tp-day-dur-lbl',
                  style: { left: `calc(${st.endPct}% + 6px)` },
                },
                formatDurationLabel(st.durationMin),
              ),
            ),
            isToday && axis.showNowLine
              ? h('div', { className: 'fm-sched-tp-now-v', style: { left: `${axis.nowPct}%` } })
              : null,
            h('div', { className: 'fm-sched-tp-scrub-line' }),
          ),
        ),
        !isCollapsed
          ? dayBlocks.length === 0
            ? h(
                'div',
                { className: 'fm-sched-tp-row is-empty', 'data-fm-sched-tp-flip': `empty:${iso}` },
                h(
                  'div',
                  { className: 'fm-sched-tp-cell-left is-empty' },
                  trimmedQuery ? '无匹配记录' : '当日无会话记录',
                ),
                h(
                  'div',
                  { className: 'fm-sched-tp-cell-right' },
                  isToday && axis.showNowLine
                    ? h('div', { className: 'fm-sched-tp-now-v', style: { left: `${axis.nowPct}%` } })
                    : null,
                ),
              )
            : dayBlocks.map((b) => renderBlockGroup(b, isToday))
          : null,
      )
    })

    return h(
      'div',
      {
        ref: shellRef,
        className: 'fm-sched-tp-shell',
        'data-fm-sched-transposed': '1',
        style: {
          '--fm-sched-tp-cols': `${effTableW}px minmax(0, 1fr)`,
          '--fm-sched-tp-hrs': String(hrs),
        },
      },
      h(
        'div',
        {
          ref: scrollRef,
          className: 'fm-sched-tp-scroll',
          onScroll: () => {
            clearRetractVeil(veilLayerRef.current, veilCleanupRef)
            hideScrubTip()
            if (typeof onScrollCanvas === 'function') onScrollCanvas()
          },
        },
        h(
          'div',
          { className: 'fm-sched-tp-head' },
          h(
            'div',
            { className: 'fm-sched-tp-th-left' },
            h('span', { className: 'fm-sched-tp-th-label' }, '日期 / 会话'),
            multiBlockIds.length > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: `fm-sched-tp-batch-btn${allMultiOpen ? ' on' : ''}`,
                    'data-fm-sched-action': 'tp-batch-toggle',
                    onClick: (ev) => {
                      if (ev && ev.stopPropagation) ev.stopPropagation()
                      captureMotion({ mode: allMultiOpen ? 'collapse-all' : 'expand-all' })
                      if (typeof onBatchToggleBlocks === 'function') onBatchToggleBlocks(!allMultiOpen, multiBlockIds)
                    },
                  },
                  allMultiOpen ? '全部收起' : '全部展开',
                )
              : null,
            h('div', {
              className: 'fm-sched-tp-resize-handle',
              title: '拖动调整左栏宽度',
              onPointerDown: handleResizeStart,
              onClick: (ev) => ev && ev.stopPropagation && ev.stopPropagation(),
            }),
          ),
          h(
            'div',
            { className: 'fm-sched-tp-th-hours', style: axis.headGridStyle },
            headHours,
            showNowLine
              ? h(
                  'div',
                  { className: 'fm-sched-tp-now-head', style: { left: `${nowPct}%` } },
                  formatMinuteHHMM(nowMinutes),
                )
              : null,
          ),
        ),
        h('div', { className: `fm-sched-tp-body${gridAnimCls ? ` ${gridAnimCls}` : ''}` }, dayGroups),
      ),
      h('div', { ref: veilLayerRef, className: 'fm-sched-tp-veil-layer', 'aria-hidden': 'true' }),
    )
  }

  return ScheduleTransposedView
}

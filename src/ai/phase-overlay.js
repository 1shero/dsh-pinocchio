// Lazy-loaded top-level overlay host for Phase Chapters context menu & rationale popover.
// Rendered as a direct child of `.fm-root` (outside `.fm-win` stacking contexts) via `client-ui-overlays.js`.
import { infoCircleSvg } from '../ui/chrome-icons.js'

const CLUE_KIND_LABELS = Object.freeze({
  topic_shift: '话题切换',
  git_commit: 'Git 提交',
  bugfix_request: '修复缺陷',
  ai_reasoning: 'AI 思考判断',
  subagent_complete: '子任务完成',
  file_scope_change: '文件范围变更',
  time_gap: '时间间隔',
  skill_command: '技能指令',
})

function fallbackMenuPlacement({ rawX, rawY, width, height, bounds, margin = 8 }) {
  const b = bounds || { left: 0, top: 0, right: 1280, bottom: 720 }
  const availW = Math.max(120, b.right - b.left - margin * 2)
  const availH = Math.max(80, b.bottom - b.top - margin * 2)
  const w = Math.min(Math.max(Number(width) || 176, 160), availW)
  const hgt = Math.max(Number(height) || 48, 40)
  const fittedH = Math.min(hgt, availH)
  const minLeft = b.left + margin
  const maxLeft = Math.max(minLeft, b.right - margin - w)
  const left = Math.max(minLeft, Math.min(Number(rawX) || minLeft, maxLeft))
  const minTop = b.top + margin
  const maxBottom = b.bottom - margin
  const y = Number(rawY) || minTop
  const top = y + hgt <= maxBottom ? Math.max(minTop, y) : Math.max(minTop, maxBottom - fittedH)
  return { left: Math.round(left), top: Math.round(top), maxHeight: Math.max(80, Math.floor(maxBottom - top)) }
}

/**
 * Clamp an anchored popover strictly inside canvas bounds, preferring below-right
 * of the trigger button and flipping cleanly above when bottom room is tight.
 */
export function computeAnchoredPopoverPlacement({
  anchorRect,
  rawX,
  rawY,
  width,
  height,
  bounds,
  margin = 10,
  gap = 6,
  computeMenuPlacement = null,
}) {
  if (!anchorRect || typeof anchorRect !== 'object') {
    const fn = typeof computeMenuPlacement === 'function' ? computeMenuPlacement : fallbackMenuPlacement
    return fn({ rawX, rawY, width, height, bounds, margin })
  }
  const b = bounds || { left: 0, top: 0, right: 1280, bottom: 720 }
  const availW = Math.max(120, b.right - b.left - margin * 2)
  const popW = Math.min(Math.max(Number(width) || 320, 176), availW)
  const naturalH = Math.max(Number(height) || 120, 48)
  const minLeft = b.left + margin
  const maxLeft = Math.max(minLeft, b.right - margin - popW)
  const anchorRight = Number.isFinite(Number(anchorRect.right)) ? Number(anchorRect.right) : Number(rawX) || minLeft
  const left = Math.max(minLeft, Math.min(anchorRight - popW, maxLeft))
  const minTop = b.top + margin
  const maxBottom = b.bottom - margin
  const belowTop = Math.max(minTop, (Number(anchorRect.bottom) || 0) + gap)
  const belowSpace = Math.max(0, maxBottom - belowTop)
  const aboveBottom = Math.min(maxBottom, (Number(anchorRect.top) || 0) - gap)
  const aboveSpace = Math.max(0, aboveBottom - minTop)
  let top = belowTop
  let maxHeight = Math.max(80, Math.floor(belowSpace))
  if (naturalH <= belowSpace) {
    top = belowTop
    maxHeight = Math.max(80, Math.floor(belowSpace))
  } else if (naturalH <= aboveSpace) {
    top = Math.max(minTop, aboveBottom - naturalH)
    maxHeight = Math.max(80, Math.floor(aboveSpace))
  } else if (aboveSpace > belowSpace) {
    top = minTop
    maxHeight = Math.max(80, Math.floor(aboveSpace))
  } else {
    top = belowTop
    maxHeight = Math.max(80, Math.floor(belowSpace))
  }
  return { left: Math.round(left), top: Math.round(top), maxHeight }
}

export function createPhaseOverlayHost(deps) {
  const h = deps.h
  const React = deps.React
  const resolveBounds =
    typeof deps.resolveMenuBounds === 'function'
      ? deps.resolveMenuBounds
      : () => ({
          left: 0,
          top: 0,
          right: typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280,
          bottom: typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 720,
        })
  const placeMenu = typeof deps.computeMenuPlacement === 'function' ? deps.computeMenuPlacement : fallbackMenuPlacement
  const useLayout = React && typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect

  function PhaseOverlayHost(props) {
    const overlay = props && props.overlay ? props.overlay : null
    const onChange = typeof props.onChange === 'function' ? props.onChange : null
    const onClose = typeof props.onClose === 'function' ? props.onClose : () => {}
    const ref = React.useRef(null)
    const headRef = React.useRef(null)
    const bodyRef = React.useRef(null)
    const isCtx = Boolean(overlay && overlay.kind === 'ctx')

    const computeInitial = () => {
      if (!overlay) return { left: 12, top: 12, maxHeight: 380 }
      const rawX = Number(overlay.x) || 200
      const rawY = Number(overlay.y) || 180
      const bounds = resolveBounds(null, rawY)
      return isCtx
        ? placeMenu({ rawX, rawY, width: 164, height: 84, bounds, margin: 8 })
        : computeAnchoredPopoverPlacement({
            anchorRect: overlay.anchorRect || null,
            rawX,
            rawY,
            width: 364,
            height: 280,
            bounds,
            margin: 10,
            computeMenuPlacement: placeMenu,
          })
    }
    const [coords, setCoords] = React.useState(computeInitial)

    const measureAndClamp = () => {
      if (!overlay || !ref.current) return
      const el = ref.current
      const rawX = Number(overlay.x) || 200
      const rawY = Number(overlay.y) || 180
      const anchorY =
        overlay.anchorRect && Number.isFinite(overlay.anchorRect.bottom) ? overlay.anchorRect.bottom : rawY
      const bounds = resolveBounds(el, anchorY)
      let next
      if (overlay.kind === 'ctx') {
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
        const width = Number(el.offsetWidth) > 0 ? Number(el.offsetWidth) : (rect && rect.width) || 160
        const height = Number(el.offsetHeight) > 0 ? Number(el.offsetHeight) : (rect && rect.height) || 72
        next = placeMenu({ rawX, rawY, width, height, bounds, margin: 8 })
      } else {
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
        const width = Number(el.offsetWidth) > 0 ? Number(el.offsetWidth) : (rect && rect.width) || 364
        const headH = headRef.current ? Number(headRef.current.offsetHeight) || 38 : 38
        const bodyH = bodyRef.current ? Number(bodyRef.current.scrollHeight) || 120 : 120
        const naturalH = Math.min(380, headH + bodyH + 4)
        next = computeAnchoredPopoverPlacement({
          anchorRect: overlay.anchorRect || null,
          rawX,
          rawY,
          width,
          height: naturalH,
          bounds,
          margin: 10,
          computeMenuPlacement: placeMenu,
        })
      }
      setCoords((prev) =>
        prev.left === next.left && prev.top === next.top && prev.maxHeight === next.maxHeight ? prev : next,
      )
    }

    const measureRef = React.useRef(null)
    measureRef.current = measureAndClamp

    if (typeof useLayout === 'function') {
      useLayout(() => {
        measureAndClamp()
      }, [
        overlay && overlay.kind,
        overlay && overlay.phase && overlay.phase.phaseId,
        overlay && overlay.x,
        overlay && overlay.y,
        overlay && overlay.anchorRect && overlay.anchorRect.left,
        overlay && overlay.anchorRect && overlay.anchorRect.right,
        overlay && overlay.anchorRect && overlay.anchorRect.top,
        overlay && overlay.anchorRect && overlay.anchorRect.bottom,
      ])
    }

    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        if (!overlay || typeof document === 'undefined') return undefined
        const onKey = (ev) => {
          if (ev && ev.key === 'Escape') {
            ev.stopPropagation()
            onClose()
          }
        }
        const onDown = (ev) => {
          const target = ev && ev.target
          if (
            target &&
            typeof target.closest === 'function' &&
            target.closest(
              '.fm-phase-ctx-menu,.fm-phase-rationale-pop,.fm-phase-icon-btn[data-phase-action="rationale"],.fm-phase-icon-btn[data-tl-action="rationale"]',
            )
          ) {
            return
          }
          onClose()
        }
        const onResize = () => {
          if (typeof measureRef.current === 'function') measureRef.current()
        }
        document.addEventListener('keydown', onKey, true)
        document.addEventListener('mousedown', onDown, true)
        if (typeof window !== 'undefined') window.addEventListener('resize', onResize, { passive: true })
        return () => {
          document.removeEventListener('keydown', onKey, true)
          document.removeEventListener('mousedown', onDown, true)
          if (typeof window !== 'undefined') window.removeEventListener('resize', onResize)
        }
      }, [Boolean(overlay), overlay && overlay.kind, overlay && overlay.phase && overlay.phase.phaseId])
    }

    const renderChevSvg = (up) =>
      h(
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
          'aria-hidden': 'true',
        },
        h('path', { d: up ? 'M3.5 9.8 8 5.3l4.5 4.5' : 'M3.5 6.2 8 10.7l4.5-4.5' }),
      )
    const renderFoldAllSvg = (expand) =>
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
        h('path', {
          d: expand ? 'M4.5 6 8 2.5 11.5 6M4.5 10 8 13.5 11.5 10' : 'M4.5 3.5 8 7l3.5-3.5M4.5 12.5 8 9l3.5 3.5',
        }),
      )

    if (!overlay || !overlay.phase) return null
    const ph = overlay.phase
    if (isCtx) {
      return h(
        'div',
        {
          ref,
          className: 'fm-phase-ctx-menu',
          role: 'menu',
          'data-phase-ctx-menu': '1',
          style: { left: coords.left + 'px', top: coords.top + 'px' },
          onPointerDown: (ev) => ev && ev.stopPropagation(),
          onClick: (ev) => ev && ev.stopPropagation(),
        },
        h(
          'button',
          {
            type: 'button',
            role: 'menuitem',
            className: 'fm-phase-ctx-item',
            'data-phase-ctx': 'rationale',
            onClick: () => {
              if (onChange) onChange(Object.assign({}, overlay, { kind: 'rationale', anchorRect: null }))
            },
          },
          infoCircleSvg(h),
          '查看分块依据',
        ),
        overlay.canToggle !== false && typeof overlay.onToggleExpand === 'function'
          ? h(
              'button',
              {
                type: 'button',
                role: 'menuitem',
                className: 'fm-phase-ctx-item',
                'data-phase-ctx': 'toggle',
                onClick: () => {
                  onClose()
                  overlay.onToggleExpand()
                },
              },
              renderChevSvg(Boolean(overlay.isExpanded)),
              overlay.isExpanded ? '收起本章' : '展开本章',
            )
          : null,
        typeof overlay.onToggleAllPhases === 'function'
          ? h(
              'button',
              {
                type: 'button',
                role: 'menuitem',
                className: 'fm-phase-ctx-item',
                'data-phase-ctx': 'toggle-all',
                onClick: () => {
                  onClose()
                  overlay.onToggleAllPhases()
                },
              },
              renderFoldAllSvg(Boolean(overlay.allCollapsed)),
              overlay.allCollapsed ? '全部展开章节' : '全部折叠章节',
            )
          : null,
      )
    }

    const rat = ph.rationale && typeof ph.rationale === 'object' ? ph.rationale : null
    const isManual = Boolean((rat && rat.source === 'manual') || (!rat && ph.boundaryLocked))
    const conf = (rat && rat.confidence) || 'high'
    const confLabel = isManual
      ? '用户手动设定'
      : conf === 'low'
        ? '低置信 · 建议复核'
        : conf === 'medium'
          ? '中置信'
          : '高置信'
    const ordNum = Number(ph.ordinal) || 0
    const ordText = ordNum > 0 ? String(Math.floor(ordNum)).padStart(2, '0') : ''
    const clues = rat && Array.isArray(rat.clues) ? rat.clues : []
    const inspected = rat && Array.isArray(rat.inspectedTurns) ? rat.inspectedTurns : []
    return h(
      'div',
      {
        ref,
        className: 'fm-phase-rationale-pop',
        role: 'dialog',
        'aria-label': '分块依据',
        'data-phase-rationale-pop': '1',
        style: {
          left: coords.left + 'px',
          top: coords.top + 'px',
          maxHeight: Math.min(380, coords.maxHeight || 380) + 'px',
        },
        onPointerDown: (ev) => ev && ev.stopPropagation(),
        onClick: (ev) => ev && ev.stopPropagation(),
      },
      h(
        'div',
        { ref: headRef, className: 'fm-rat-head' },
        ordText ? h('span', { className: 'fm-phase-ord' }, ordText) : null,
        h('span', { className: 'fm-rat-title' }, `${ph.title18 || '未命名阶段'} · #${ph.startTurn}–#${ph.endTurn}`),
        h('span', { className: 'fm-rat-conf ' + (isManual ? 'is-manual' : 'is-' + conf) }, confLabel),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-rat-close',
            'aria-label': '关闭分块依据',
            onClick: () => onClose(),
          },
          '×',
        ),
      ),
      h(
        'div',
        { ref: bodyRef, className: 'fm-rat-body' },
        h(
          'div',
          { className: 'fm-rat-summary' },
          (rat && rat.cutSummary) ||
            (isManual
              ? '此分割边界由用户手动设定或锁定。'
              : '该章节生成于旧版本或尚无详细依据，点击「重划」可用高精度 Agent 重新生成。'),
        ),
        clues.length > 0
          ? h(
              'ol',
              { className: 'fm-rat-clues' },
              clues.map((c, idx) =>
                h(
                  'li',
                  { key: 'cl-' + idx, className: 'fm-rat-clue' },
                  h('span', { className: 'fm-rat-kind' }, CLUE_KIND_LABELS[c.kind] || c.kind || '线索'),
                  Number(c.turn) > 0
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-rat-turn-btn',
                          'data-rationale-jump-turn': String(c.turn),
                          onClick: () => {
                            onClose()
                            if (typeof overlay.onJumpTurn === 'function') overlay.onJumpTurn(c.turn)
                          },
                        },
                        `#${c.turn}`,
                      )
                    : null,
                  h('span', { className: 'fm-rat-detail' }, c.detail || ''),
                ),
              ),
            )
          : null,
        inspected.length > 0
          ? h(
              'div',
              { className: 'fm-rat-inspected' },
              h('span', null, 'Agent 复核原文：'),
              inspected.map((tn) =>
                h(
                  'button',
                  {
                    key: 'ins-' + tn,
                    type: 'button',
                    className: 'fm-rat-turn-btn',
                    'data-rationale-jump-turn': String(tn),
                    onClick: () => {
                      onClose()
                      if (typeof overlay.onJumpTurn === 'function') overlay.onJumpTurn(tn)
                    },
                  },
                  `#${tn}`,
                ),
              ),
            )
          : null,
      ),
    )
  }

  return { PhaseOverlayHost }
}

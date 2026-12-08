/**
 * M9.8 / M9.9 Prism Multi-Spectrum Canvas Shell (`src/prism/canvas.js`).
 *
 * Thin host canvas shell owning the Apple Intelligence 5-pass perimeter glow state machine,
 * loading skeleton, and symmetric `createLensRegistry()`. Registers pluggable lens modules
 * (`briefing` extracted to `src/prism/lenses/briefing.js`, plus additional spectra).
 *
 * Zero module-level mutable state.
 */
import {
  DEFAULT_BRIEFING_LENS,
  PRISM_EDGE_GLOW_TIMINGS,
  createLensRegistry,
  deriveLensGlowPalette,
  normalizePrismClientKey,
  resolvePrismEdgeGlowState,
} from './state.js'
import {
  PRISM_LEFT_COL_ACCENTS,
  PRISM_RIGHT_GRP_ACCENTS,
  createBriefingClientLens,
  formatShortRelPath,
  splitBulletinLead,
  splitEditorialHeadline,
  splitRelDirAndLeaf,
} from './lenses/briefing.js'
import { createGazetteClientLens } from './lenses/gazette.js'

export {
  PRISM_LEFT_COL_ACCENTS,
  PRISM_RIGHT_GRP_ACCENTS,
  formatShortRelPath,
  splitBulletinLead,
  splitEditorialHeadline,
  splitRelDirAndLeaf,
}

function renderPrismEdgeGlow(h) {
  return h(
    'div',
    { className: 'prism-edge-glow', 'data-prism-edge-glow': '1', 'aria-hidden': 'true' },
    h('div', { className: 'prism-glow-pass is-outer' }, h('div', { className: 'prism-glow-stroke is-outer-stroke' })),
    h(
      'div',
      { className: 'prism-glow-inner-clip' },
      h(
        'div',
        { className: 'prism-glow-pass is-ambient' },
        h('div', { className: 'prism-glow-stroke is-ambient-stroke' }),
      ),
      h('div', { className: 'prism-glow-pass is-mid' }, h('div', { className: 'prism-glow-stroke is-mid-stroke' })),
      h('div', { className: 'prism-glow-pass is-hot' }, h('div', { className: 'prism-glow-stroke is-hot-stroke' })),
    ),
    h('div', { className: 'prism-glow-stroke is-crisp' }),
  )
}

function renderPrismLoadingSkeleton(h) {
  const bar = (width, height, extraStyle) =>
    h('div', {
      className: 'prism-skel-bar',
      style: Object.assign({ width, height }, extraStyle || {}),
    })
  return h(
    'div',
    { className: 'prism-scroll is-workbench-b', 'data-prism-skeleton': '1', 'aria-label': '正在扫描目录元数据…' },
    h(
      'div',
      { className: 'prism-workbench-B prism-skeleton-workbench' },
      h(
        'div',
        { className: 'prism-col-stack is-left' },
        h(
          'section',
          { className: 'prism-card prism-card-semantic' },
          h(
            'div',
            { className: 'prism-skel-row', style: { justifyContent: 'space-between' } },
            bar('168px', '12px'),
            bar('136px', '12px'),
          ),
          bar('74%', '21px', { marginTop: '10px' }),
          h('div', { className: 'prism-skel-divider' }),
          h(
            'div',
            { className: 'prism-skel-grid-2' },
            h(
              'div',
              { className: 'prism-skel-stack' },
              bar('90px', '13px'),
              bar('100%', '11px'),
              bar('86%', '11px'),
              bar('92%', '11px'),
            ),
            h(
              'div',
              { className: 'prism-skel-stack' },
              bar('84px', '13px'),
              bar('95%', '11px'),
              bar('80%', '11px'),
              bar('88%', '11px'),
            ),
          ),
        ),
        h(
          'section',
          { className: 'prism-card prism-card-fill prism-card-timeline' },
          h(
            'div',
            { className: 'prism-skel-row', style: { justifyContent: 'space-between' } },
            bar('152px', '14px'),
            bar('116px', '20px', { borderRadius: '3px' }),
          ),
          h('div', { className: 'prism-skel-divider' }),
          h(
            'div',
            { className: 'prism-skel-stack', style: { gap: '11px' } },
            bar('92%', '13px'),
            bar('82%', '13px'),
            bar('94%', '13px'),
            bar('76%', '13px'),
            bar('88%', '13px'),
          ),
        ),
      ),
      h(
        'div',
        { className: 'prism-col-stack is-right' },
        h(
          'section',
          { className: 'prism-metrics' },
          bar('118px', '14px'),
          h(
            'div',
            { className: 'prism-skel-stat-grid' },
            h('div', { className: 'prism-skel-bar prism-skel-stat' }),
            h('div', { className: 'prism-skel-bar prism-skel-stat' }),
            h('div', { className: 'prism-skel-bar prism-skel-stat' }),
          ),
          bar('100%', '6px', { marginTop: '11px', borderRadius: '2px' }),
        ),
        h(
          'section',
          { className: 'prism-card prism-card-fill prism-card-guide' },
          bar('110px', '14px'),
          h('div', { className: 'prism-skel-divider' }),
          h(
            'div',
            { className: 'prism-skel-stack', style: { gap: '11px' } },
            bar('100%', '26px', { borderRadius: '3px' }),
            bar('86%', '13px'),
            bar('74%', '13px'),
            bar('90%', '13px'),
            bar('80%', '13px'),
            bar('68%', '13px'),
          ),
        ),
      ),
    ),
  )
}

export function createPrismCanvas(deps = {}) {
  const h = deps.h
  const React = deps.React
  const getState = deps.getState
  const prismClient = deps.prismClient
  const onPreviewFile = typeof deps.onPreviewFile === 'function' ? deps.onPreviewFile : () => {}
  const onOpenEntry = typeof deps.onOpenEntry === 'function' ? deps.onOpenEntry : () => {}
  const onContextMenu = typeof deps.onContextMenu === 'function' ? deps.onContextMenu : () => {}
  const drag = deps.drag || null

  const lensRegistry =
    deps.lensRegistry && typeof deps.lensRegistry.register === 'function' ? deps.lensRegistry : createLensRegistry()

  const briefingLens = createBriefingClientLens({
    h,
    getState,
    prismClient,
    onPreviewFile,
    onOpenEntry,
    onContextMenu,
    drag,
  })
  lensRegistry.register(briefingLens.descriptor)

  const gazetteLens = createGazetteClientLens({
    h,
    React,
    getState,
    prismClient,
    highlighter: deps.highlighter || null,
    uiPrimitives: deps.uiPrimitives || null,
    onOpenImageLightbox: typeof deps.onOpenImageLightbox === 'function' ? deps.onOpenImageLightbox : null,
    copyText: typeof deps.copyText === 'function' ? deps.copyText : null,
    onPreviewFile,
  })
  lensRegistry.register(gazetteLens.descriptor)

  function PrismCanvas(props) {
    const win = props.win
    const [selectedRel, setSelectedRel] = React.useState('')
    const [tlFilterChoice, setTlFilterChoice] = React.useState({ path: '', value: '' })
    const [expandedBuckets, setExpandedBuckets] = React.useState({})
    const [guideQuery, setGuideQuery] = React.useState('')
    const timelineScrollRef = React.useRef(null)
    const [timedGlow, setTimedGlow] = React.useState(() => ({ phase: 'idle', palette: 'spectrum', fadeFrom: 'burst' }))
    const glowMetaRef = React.useRef({
      mounted: false,
      pathKey: '',
      lensId: '',
      wasLoading: false,
      wasGenerating: false,
    })
    const glowTimersRef = React.useRef({ fade: null, idle: null })

    const prismSlice = (getState().prism && getState().prism.byWindow) || {}
    const winState = prismSlice[win.id] || {}
    const data = winState.data || null
    const currentPath = (data && data.rootPath) || win.path || ''
    const pathKey = normalizePrismClientKey(currentPath)
    const isLoading = Boolean(winState.loading && !data)
    const isGenerating = Boolean(winState.generating)
    const defaultTlFilter = data && data.git && data.git.present ? 'git' : 'all'
    const tlFilter =
      tlFilterChoice.path === currentPath && tlFilterChoice.value ? tlFilterChoice.value : defaultTlFilter
    const setTlFilter = (val) => setTlFilterChoice({ path: currentPath, value: val })
    const activeLensId = win.prismLens || 'briefing'
    const activeLens = lensRegistry.get(activeLensId) || lensRegistry.list()[0]
    const effectiveLensId = activeLens ? activeLens.id : 'briefing'
    const lensGlowColors = deriveLensGlowPalette(activeLens)

    React.useEffect(() => {
      const clearGlowTimers = () => {
        if (glowTimersRef.current.fade) {
          clearTimeout(glowTimersRef.current.fade)
          glowTimersRef.current.fade = null
        }
        if (glowTimersRef.current.idle) {
          clearTimeout(glowTimersRef.current.idle)
          glowTimersRef.current.idle = null
        }
      }
      const scheduleFade = (holdMs, palette, fadeFrom = 'burst') => {
        clearGlowTimers()
        if (holdMs <= 0) {
          setTimedGlow({ phase: 'fading', palette, fadeFrom })
          glowTimersRef.current.idle = setTimeout(() => {
            glowTimersRef.current.idle = null
            setTimedGlow({ phase: 'idle', palette: 'spectrum', fadeFrom: 'burst' })
          }, PRISM_EDGE_GLOW_TIMINGS.fadeMs + 20)
          return
        }
        glowTimersRef.current.fade = setTimeout(() => {
          glowTimersRef.current.fade = null
          setTimedGlow({ phase: 'fading', palette, fadeFrom })
          glowTimersRef.current.idle = setTimeout(() => {
            glowTimersRef.current.idle = null
            setTimedGlow({ phase: 'idle', palette: 'spectrum', fadeFrom: 'burst' })
          }, PRISM_EDGE_GLOW_TIMINGS.fadeMs + 20)
        }, holdMs)
      }

      const meta = glowMetaRef.current
      if (isLoading) {
        clearGlowTimers()
        meta.mounted = true
        meta.pathKey = pathKey
        meta.lensId = effectiveLensId
        meta.wasLoading = true
        return clearGlowTimers
      }
      if (isGenerating) {
        clearGlowTimers()
        meta.mounted = true
        meta.pathKey = pathKey
        meta.lensId = effectiveLensId
        meta.wasLoading = false
        meta.wasGenerating = true
        return clearGlowTimers
      }
      if (meta.wasLoading) {
        meta.wasLoading = false
        meta.mounted = true
        meta.pathKey = pathKey
        meta.lensId = effectiveLensId
        setTimedGlow({ phase: 'entering', palette: 'spectrum', fadeFrom: 'burst' })
        scheduleFade(PRISM_EDGE_GLOW_TIMINGS.settleHoldMs, 'spectrum', 'burst')
        return clearGlowTimers
      }
      if (meta.wasGenerating) {
        meta.wasGenerating = false
        meta.mounted = true
        meta.pathKey = pathKey
        meta.lensId = effectiveLensId
        scheduleFade(0, 'lens', 'pulse')
        return clearGlowTimers
      }
      if (!meta.mounted || meta.pathKey !== pathKey) {
        // Cached/ready data available immediately (e.g. toggling Prism off/on in the same folder):
        // stay quiet in idle instead of replaying the entry glow every time.
        meta.mounted = true
        meta.pathKey = pathKey
        meta.lensId = effectiveLensId
        return undefined
      }
      if (meta.lensId !== effectiveLensId) {
        meta.lensId = effectiveLensId
        setTimedGlow({ phase: 'pulse', palette: 'lens', fadeFrom: 'pulse' })
        scheduleFade(PRISM_EDGE_GLOW_TIMINGS.pulseHoldMs, 'lens', 'pulse')
        return clearGlowTimers
      }
      return undefined
    }, [pathKey, effectiveLensId, isLoading, isGenerating])

    React.useEffect(
      () => () => {
        if (glowTimersRef.current.fade) clearTimeout(glowTimersRef.current.fade)
        if (glowTimersRef.current.idle) clearTimeout(glowTimersRef.current.idle)
      },
      [],
    )

    const glowState = resolvePrismEdgeGlowState({
      isLoading,
      isGenerating,
      timedPhase: timedGlow.phase,
      timedPalette: timedGlow.palette,
      timedFadeFrom: timedGlow.fadeFrom,
    })

    const toggleBucket = (bucketKey) => {
      setExpandedBuckets((prev) => Object.assign({}, prev, { [bucketKey]: !prev[bucketKey] }))
    }

    return h(
      'div',
      {
        className: 'prism-canvas',
        'data-prism-lens': effectiveLensId,
        'data-glow-phase': glowState.phase,
        'data-glow-palette': glowState.palette,
        style: {
          '--glow-c1': lensGlowColors.c1,
          '--glow-c2': lensGlowColors.c2,
          '--glow-c3': lensGlowColors.c3,
          '--glow-c4': lensGlowColors.c4,
          '--glow-fade-from':
            glowState.fadeFrom === 'pulse' ? 'var(--glow-pulse-opacity)' : 'var(--glow-burst-opacity)',
        },
        onContextMenu: (event) => {
          if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
            const sel = window.getSelection()
            if (sel && !sel.isCollapsed && String(sel.toString() || '').trim().length >= 1) {
              return
            }
          }
          if (event && typeof event.preventDefault === 'function') event.preventDefault()
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
        },
      },
      glowState.phase !== 'idle' ? renderPrismEdgeGlow(h) : null,
      isLoading
        ? renderPrismLoadingSkeleton(h)
        : winState.blockedReason
          ? h(
              'div',
              { className: 'prism-scroll' },
              h(
                'div',
                { className: 'prism-local-notice' },
                h(
                  'div',
                  null,
                  h('div', { className: 'prism-local-notice-title' }, '已拦截过宽目录'),
                  h('div', { className: 'prism-local-notice-desc' }, winState.error || '暂不支持分析该路径'),
                ),
              ),
            )
          : activeLens
            ? activeLens.render({
                win,
                winState,
                data,
                currentPath,
                animateReveal: glowState.phase === 'entering' || glowState.phase === 'pulse',
                selectedRel,
                setSelectedRel,
                tlFilter,
                setTlFilter,
                expandedBuckets,
                toggleBucket,
                guideQuery,
                setGuideQuery,
                timelineScrollRef,
              })
            : null,
    )
  }

  return { PrismCanvas, lensRegistry, briefingLens, gazetteLens }
}

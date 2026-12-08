/**
 * Gazette ("专属报道") Client Lens Module (`src/prism/lenses/gazette.js`) — V2.
 *
 * Exports `createGazetteClientLens(deps)` returning:
 * - `descriptor`: spectrum slot 2 (`#fb923c`, band `[0.2, 0.4]`) + `render` entry
 * - `renderCanvas`: 7 tailored publication layouts, rich block stream (paragraphs, subheads,
 *   pullquotes, semantic callouts, 9 vector/photo figures, Shiki code blocks, KaTeX MathML
 *   equations, offline sandboxed interactive HTML widgets), dark/paper-light reading surface
 *   toggle, and 1-click quick reprint-with-voice switcher
 * - `renderSettingsPane`: Editorial Desk settings (masthead, stance, 8 publication voices,
 *   tri-state interactive widget switch, wishlist, trackedPaths, blocklist)
 *
 * Zero module-level mutable state.
 */
import {
  DEFAULT_GAZETTE_LENS,
  GAZETTE_STANCE_OPTIONS,
  GAZETTE_VOICE_OPTIONS,
  normalizeClientGazetteVoice,
  normalizePrismClientKey,
} from '../state.js'
import { splitEditorialHeadline } from './briefing.js'
import { renderGazetteInfographic, shouldConceptFlowBeVertical } from './gazette-infographics.js'
import { createGazetteLayouts } from './gazette-layouts.js'
import {
  createGazetteCodeBlock,
  isDropCapEligible,
  isLeadAccentEligible,
  normalizeStoryBlocks,
  renderEquationBlock,
  renderInlineRichText,
} from './gazette-rich.js'
import { createGazetteSandboxWidget } from './gazette-widget.js'

const STANCE_LABELS = Object.freeze({
  independent: '独立/第三方报道',
  communicative: '传播性报道',
  commentary: '评论性报道',
})

const VOICE_META = Object.freeze({
  auto: Object.freeze({
    label: '自动按目录匹配',
    badge: '智能匹配',
    accent: '#5D7E5A',
    tone: 'sage',
    spine: 'FEATURE',
    ribbonTitle: true,
    dropCap: true,
  }),
  feature: Object.freeze({
    label: '深度特写',
    badge: 'NYT / Guardian',
    accent: '#5D7E5A',
    tone: 'sage',
    spine: 'FEATURE',
    ribbonTitle: true,
    dropCap: true,
  }),
  economist: Object.freeze({
    label: '锐评周刊',
    badge: 'The Economist',
    accent: '#E3120B',
    tone: 'econ',
    spine: 'BRIEFING',
    ribbonTitle: false,
    dropCap: true,
  }),
  sciam: Object.freeze({
    label: '科学画报',
    badge: 'Scientific American',
    accent: '#5B89A6',
    tone: 'cerulean',
    spine: 'MECHANISM',
    ribbonTitle: true,
    dropCap: true,
  }),
  '3b1b': Object.freeze({
    label: '直觉课',
    badge: '3Blue1Brown',
    accent: '#58C4DD',
    tone: '3b1b',
    spine: 'INTUITION',
    ribbonTitle: false,
    dropCap: false,
  }),
  engblog: Object.freeze({
    label: '工程深潜',
    badge: 'Engineering Blog',
    accent: '#8D6A71',
    tone: 'mauve',
    spine: 'DEEP DIVE',
    ribbonTitle: false,
    dropCap: false,
  }),
  nature: Object.freeze({
    label: '学术通讯',
    badge: 'Nature Comm.',
    accent: '#2557A7',
    tone: 'nature',
    spine: 'COMMUNICATIONS',
    ribbonTitle: false,
    dropCap: false,
  }),
  poster: Object.freeze({
    label: '学术路演海报',
    badge: 'BetterPoster 2.0',
    accent: '#D4B23E',
    tone: 'ochre',
    spine: 'POSTER',
    ribbonTitle: false,
    dropCap: false,
  }),
})

const CALLOUT_LABELS = Object.freeze({
  ponder: '停下来想想 · Pause & Ponder',
  mechanism: '核心机制 · Mechanism',
  limitation: '局限与边界条件',
  tradeoff: '设计取舍 · Trade-offs',
  'in-brief': 'In Brief · 要点速览',
  note: '编辑按语',
})

const CALLOUT_SHORT_BADGES = Object.freeze({
  ponder: '停下来想想',
  mechanism: '核心机制',
  limitation: '局限边界',
  tradeoff: '设计取舍',
  'in-brief': '要点速览',
  note: '编辑按语',
})

const CALLOUT_TONES = Object.freeze({
  ponder: 'ochre',
  mechanism: 'sage',
  limitation: 'mauve',
  tradeoff: 'cerulean',
  'in-brief': 'nature',
  note: 'cerulean',
})

const VECTOR_FIGURE_KINDS = Object.freeze({
  'concept-flow': true,
  'before-after': true,
  'evolution-timeline': true,
  'stat-strip': true,
  'economist-chart': true,
  'commit-pulse': true,
  'diff-balance': true,
  'category-mix': true,
})

const DOC_REGION_LABELS = Object.freeze({
  top: '上半页',
  middle: '中段',
  bottom: '下半页',
})

const GAZETTE_LIGHTBOX_LABELS = Object.freeze({
  dialog: '插图高清大图预览',
  close: '关闭预览',
})

function normalizeFigureRegion(raw) {
  const s = String(raw || 'full')
    .trim()
    .toLowerCase()
  return s === 'top' || s === 'middle' || s === 'bottom' ? s : 'full'
}

const MIN_FLOAT_PROSE_COLS = 440
const PROSE_WIDE_CHAR_RE = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe6f\uff00-\uffef]/

/**
 * Estimate rendered visual column width of a prose paragraph (CJK = 2 cols, ASCII = 1 col)
 * after stripping Markdown emphasis/backtick/citation syntax and collapsing verbose `$...$` TeX
 * so English paragraphs and LaTeX-heavy short notes cannot prematurely trigger side-floating.
 */
function estimateRenderedProseCols(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/\$\$[^$]+\$\$/g, '123456789012')
    .replace(/\$[^$\n]+\$/g, '1234567890')
    .replace(/\[\^\d{1,2}\]/g, '')
    .replace(/==/g, '')
    .replace(/[*`]/g, '')
  let cols = 0
  for (const ch of cleaned) {
    cols += PROSE_WIDE_CHAR_RE.test(ch) ? 2 : 1
  }
  return cols
}

function countConsecutiveFollowingProseCols(blocks, figIdx) {
  let total = 0
  for (let i = figIdx + 1; i < blocks.length; i += 1) {
    const blk = blocks[i]
    if (!blk || blk.type !== 'paragraph') break
    total += estimateRenderedProseCols(blk.text)
  }
  return total
}

function makeFigureShapeKey(rootPath, relPath, page, region) {
  return `${normalizePrismClientKey(rootPath)}|${String(relPath || '')
    .trim()
    .toLowerCase()}|${Math.max(1, Math.round(Number(page) || 1))}|${normalizeFigureRegion(region)}`
}

function joinFullPath(rootPath, relPath) {
  const root = String(rootPath || '').replace(/[\\/]+$/, '')
  const rel = String(relPath || '').replace(/^[\\/]+/, '')
  if (!root) return rel
  if (!rel) return root
  const sep = root.includes('\\') ? '\\' : '/'
  return `${root}${sep}${rel.replace(/[\\/]+/g, sep)}`
}

function formatIssueDate(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return ''
  try {
    const d = new Date(n)
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${y}.${m}.${day}`
  } catch {
    return ''
  }
}

function defaultBaseName(p) {
  const parts = String(p || '')
    .split(/[\\/]+/)
    .filter(Boolean)
  return parts[parts.length - 1] || String(p || '')
}

function resolveConcreteVoice(rawVoice) {
  const normalized = normalizeClientGazetteVoice(rawVoice, 'feature')
  return normalized === 'auto' ? 'feature' : normalized
}

export function createGazetteClientLens(deps = {}) {
  const h = deps.h
  const React = deps.React
  const getState = typeof deps.getState === 'function' ? deps.getState : null
  const prismClient = deps.prismClient
  const highlighter = deps.highlighter || null
  const uiPrimitives = deps.uiPrimitives || null
  const onOpenImageLightbox = typeof deps.onOpenImageLightbox === 'function' ? deps.onOpenImageLightbox : null
  const copyText = typeof deps.copyText === 'function' ? deps.copyText : null
  const onPreviewFile = typeof deps.onPreviewFile === 'function' ? deps.onPreviewFile : () => {}

  const GazetteCodeBlock = createGazetteCodeBlock({
    h,
    React,
    highlighter,
    copyText,
    onPreviewFile: (root, rel) => {
      if (root && rel) onPreviewFile('', joinFullPath(root, rel))
    },
  })
  const GazetteSandboxWidget = createGazetteSandboxWidget({ h, React })

  function GazetteFigure(props) {
    const fig = props.figure || {}
    const rootPath = props.rootPath || ''
    const winId = props.winId || ''
    const scanStats = props.scanStats || null
    const spectrum = props.spectrum || null
    const git = props.git || null
    const storyCommitHashes = Array.isArray(props.storyCommitHashes) ? props.storyCommitHashes : []
    const accentColor = props.accentColor || '#fb923c'
    const floatMode = props.floatMode === 'right' || props.floatMode === 'left' ? props.floatMode : 'none'
    const figureClass =
      floatMode === 'right' ? 'is-float-right' : floatMode === 'left' ? 'is-float-left' : 'is-block-wide'
    const onReportShape = typeof props.onReportShape === 'function' ? props.onReportShape : null
    const kind = String(fig.kind || '').toLowerCase()
    const relPath = String(fig.path || '').trim()
    const page = Math.max(1, Math.round(Number(fig.page) || 1))
    const region = normalizeFigureRegion(fig.region)
    const caption = String(fig.caption || '').trim()
    const shapeKey = makeFigureShapeKey(rootPath, relPath, page, region)

    const [loaded, setLoaded] = React.useState(null)
    const [lightboxOpen, setLightboxOpen] = React.useState(false)
    const loadKey = `${rootPath}|${kind}|${relPath}|${page}|${region}`
    const requestedKeyRef = React.useRef('')

    React.useEffect(() => {
      if (kind !== 'image' && kind !== 'doc-page') return undefined
      if (!rootPath || !relPath || !prismClient || typeof prismClient.loadGazetteFigure !== 'function') return undefined
      if (requestedKeyRef.current === loadKey) return undefined
      requestedKeyRef.current = loadKey
      setLoaded(null)
      setLightboxOpen(false)
      let cancelled = false
      Promise.resolve(prismClient.loadGazetteFigure({ path: rootPath, relPath, page, region }))
        .then((res) => {
          if (cancelled) return
          const normalized = res || { ok: false }
          setLoaded(normalized)
          if (onReportShape && normalized.ok && Number(normalized.width) > 0 && Number(normalized.height) > 0) {
            onReportShape(shapeKey, Number(normalized.width) / Number(normalized.height) < 0.95 ? 'portrait' : 'wide')
          }
        })
        .catch(() => {
          if (!cancelled) setLoaded({ ok: false })
        })
      return () => {
        cancelled = true
        if (requestedKeyRef.current === loadKey) {
          requestedKeyRef.current = ''
        }
      }
    }, [loadKey])

    React.useEffect(() => {
      if (!lightboxOpen || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
        return undefined
      }
      if (uiPrimitives && typeof uiPrimitives.ImageLightbox === 'function') return undefined
      const onKeyDown = (event) => {
        if (event && event.key === 'Escape') {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          setLightboxOpen(false)
        }
      }
      window.addEventListener('keydown', onKeyDown)
      return () => window.removeEventListener('keydown', onKeyDown)
    }, [lightboxOpen])

    if (kind === 'infographic' || VECTOR_FIGURE_KINDS[kind]) {
      return renderGazetteInfographic(
        h,
        Object.assign({}, fig, {
          chartKind: kind === 'infographic' ? fig.chartKind || 'commit-pulse' : kind,
          scanStats,
          spectrum,
          git,
          storyCommitHashes,
          accentColor,
          caption,
          figureClass,
          floatMode,
        }),
      )
    }
    if (kind === 'code-excerpt') {
      return renderGazetteInfographic(h, {
        chartKind: 'code-excerpt',
        codeExcerpt: fig.snippet || '',
        path: relPath,
        caption,
        figureClass: 'is-block-wide',
      })
    }
    if (kind === 'image' || kind === 'doc-page') {
      if (loaded && loaded.ok === false) {
        return null
      }
      const stopBubble = (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      const hasImage = Boolean(loaded && loaded.ok && loaded.dataUrl)
      const regionBadge = kind === 'doc-page' && DOC_REGION_LABELS[region] ? ` · ${DOC_REGION_LABELS[region]}` : ''
      const lightboxNode =
        lightboxOpen && hasImage
          ? uiPrimitives && typeof uiPrimitives.ImageLightbox === 'function'
            ? h(uiPrimitives.ImageLightbox, {
                src: loaded.dataUrl,
                alt: caption || defaultBaseName(relPath),
                labels: GAZETTE_LIGHTBOX_LABELS,
                onClose: () => setLightboxOpen(false),
              })
            : h(
                'div',
                {
                  className: 'gazette-lightbox-backdrop',
                  role: 'dialog',
                  'aria-modal': 'true',
                  'aria-label': GAZETTE_LIGHTBOX_LABELS.dialog,
                  onPointerDown: stopBubble,
                  onMouseDown: (event) => {
                    stopBubble(event)
                    if (event && event.target === event.currentTarget) setLightboxOpen(false)
                  },
                  onClick: stopBubble,
                },
                h('img', {
                  className: 'gazette-lightbox-img',
                  src: loaded.dataUrl,
                  alt: caption || defaultBaseName(relPath),
                  onPointerDown: stopBubble,
                  onMouseDown: stopBubble,
                  onClick: stopBubble,
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'gazette-lightbox-close',
                    'aria-label': GAZETTE_LIGHTBOX_LABELS.close,
                    onPointerDown: stopBubble,
                    onMouseDown: stopBubble,
                    onClick: (event) => {
                      stopBubble(event)
                      setLightboxOpen(false)
                    },
                  },
                  '×',
                ),
              )
          : null

      return h(
        'figure',
        {
          className: `gazette-figure gazette-photo-figure ${figureClass}`,
          'data-gazette-figure-kind': kind,
          'data-gazette-figure-path': relPath,
          'data-gazette-figure-region': region,
          'data-gazette-float': floatMode,
        },
        hasImage
          ? h(
              'button',
              {
                type: 'button',
                className: 'gazette-figure-img-btn',
                'data-gazette-figure-zoom': '1',
                title: '点击放大查看高清原图',
                'aria-label': `放大查看 ${caption || defaultBaseName(relPath)}`,
                onClick: (event) => {
                  stopBubble(event)
                  if (!(uiPrimitives && typeof uiPrimitives.ImageLightbox === 'function') && onOpenImageLightbox) {
                    onOpenImageLightbox({
                      src: loaded.dataUrl,
                      alt: caption || defaultBaseName(relPath),
                      title: caption || defaultBaseName(relPath),
                    })
                    return
                  }
                  setLightboxOpen(true)
                },
              },
              h('img', {
                className: 'gazette-figure-img',
                src: loaded.dataUrl,
                alt: caption || relPath,
                loading: 'lazy',
                onLoad: (event) => {
                  const img = event && event.currentTarget
                  if (onReportShape && img && img.naturalWidth > 0 && img.naturalHeight > 0) {
                    onReportShape(shapeKey, img.naturalWidth / img.naturalHeight < 0.95 ? 'portrait' : 'wide')
                  }
                },
              }),
              h('span', { className: 'gazette-figure-zoom-hint', 'aria-hidden': 'true' }, '点击放大'),
            )
          : h(
              'div',
              { className: 'gazette-figure-placeholder' },
              kind === 'doc-page'
                ? `正在渲染 ${defaultBaseName(relPath)} 第 ${page} 页…`
                : `正在加载 ${defaultBaseName(relPath)}…`,
            ),
        h(
          'figcaption',
          { className: 'gazette-figcaption' },
          kind === 'doc-page'
            ? h(
                'span',
                { className: 'gazette-page-tag' },
                `${defaultBaseName(relPath)} · P.${(loaded && loaded.page) || page}${regionBadge}`,
              )
            : h('span', { className: 'gazette-page-tag' }, defaultBaseName(relPath)),
          caption ? ` ${caption}` : '',
          relPath
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'gazette-figure-open-btn',
                  'data-gazette-open-source': '1',
                  title: `在预览面板打开原文件：${relPath}`,
                  onClick: (event) => {
                    stopBubble(event)
                    onPreviewFile(winId, joinFullPath(rootPath, relPath))
                  },
                },
                '↗ 原文件',
              )
            : null,
        ),
        lightboxNode
          ? h(
              'span',
              {
                style: { display: 'contents' },
                'data-gazette-lightbox': '1',
                onPointerDown: stopBubble,
                onMouseDown: stopBubble,
                onClick: stopBubble,
                onDoubleClick: stopBubble,
                onContextMenu: stopBubble,
              },
              lightboxNode,
            )
          : null,
      )
    }
    return null
  }

  function renderEvidenceBar({
    win,
    rootPath,
    evidencePaths,
    evidenceCommits,
    commitLookup,
    defaultCommitRange = null,
    onOpenDiff = null,
  }) {
    const paths = Array.isArray(evidencePaths) ? evidencePaths.filter(Boolean) : []
    const commits = Array.isArray(evidenceCommits) ? evidenceCommits.filter(Boolean) : []
    if (paths.length === 0 && commits.length === 0) return null
    const singleFileCommit =
      commits.length === 1
        ? commits[0]
        : defaultCommitRange && defaultCommitRange.commit
          ? defaultCommitRange.commit
          : commits[0] || ''
    const rangeFrom =
      commits.length > 1 ? commits[commits.length - 1] : (defaultCommitRange && defaultCommitRange.fromCommit) || ''
    const rangeTo = commits.length > 1 ? commits[0] : (defaultCommitRange && defaultCommitRange.toCommit) || ''
    const canOpenSingleFileDiff = Boolean(
      typeof onOpenDiff === 'function' && (singleFileCommit || (rangeFrom && rangeTo)),
    )
    return h(
      'div',
      { className: 'gazette-evidence-bar' },
      h('span', { className: 'gazette-evidence-label' }, '来源索引'),
      paths.map((rel) =>
        canOpenSingleFileDiff
          ? h(
              'span',
              { key: `ev-file-${rel}`, className: 'gazette-evidence-file-group' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'gazette-evidence-chip',
                  'data-gazette-evidence-file': rel,
                  title: `预览证据文件：${rel}`,
                  onClick: () => onPreviewFile(win.id, joinFullPath(rootPath, rel)),
                },
                defaultBaseName(rel),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'gazette-evidence-diff-mini',
                  'data-gazette-evidence-file-diff': rel,
                  title: `在预览面板查看 ${rel} 局部 Diff`,
                  onClick: (event) => {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    onOpenDiff({
                      relPath: rel,
                      commit: rangeFrom && rangeTo ? '' : singleFileCommit,
                      fromCommit: rangeFrom,
                      toCommit: rangeTo,
                      label: defaultBaseName(rel),
                    })
                  },
                },
                'Diff',
              ),
            )
          : h(
              'button',
              {
                key: `ev-file-${rel}`,
                type: 'button',
                className: 'gazette-evidence-chip',
                'data-gazette-evidence-file': rel,
                title: `预览证据文件：${rel}`,
                onClick: () => onPreviewFile(win.id, joinFullPath(rootPath, rel)),
              },
              defaultBaseName(rel),
            ),
      ),
      commits.map((sha) => {
        const meta = commitLookup && commitLookup.get(String(sha).toLowerCase())
        const short = (meta && meta.shortHash) || String(sha).slice(0, 7)
        const statText = meta && (meta.added || meta.removed) ? ` [+${meta.added || 0} -${meta.removed || 0}]` : ''
        return h(
          'button',
          {
            key: `ev-commit-${sha}`,
            type: 'button',
            className: 'gazette-evidence-chip is-commit',
            'data-gazette-evidence-commit': sha,
            title: meta ? `${short}: ${meta.subject || ''}` : `查看提交 ${short} Diff`,
            onClick: () => prismClient && prismClient.openGitDiff(win.id, rootPath, { commit: sha }),
          },
          `commit ${short}${statText}`,
        )
      }),
    )
  }

  function renderStoryBlocks({
    story,
    voiceStyle,
    isLead,
    paperLight,
    accentColor,
    rootPath,
    stats,
    spectrum,
    git,
    onCiteClick,
    onOpenDiff,
    winId,
    allowFloat,
    figureShapes,
    onReportFigureShape,
  }) {
    const blocks = normalizeStoryBlocks(story)
    const voiceMeta = VOICE_META[voiceStyle] || VOICE_META.feature
    const allowDropCap = Boolean(isLead && voiceMeta.dropCap)
    const floatingEnabled = allowFloat !== false && voiceStyle !== 'poster'
    let dropCapConsumed = false
    let floatOrdinal = 0

    return h(
      'div',
      { className: 'gazette-story-body' },
      blocks.map((block, bIdx) => {
        if (!block || !block.type) return null
        const key = `blk-${bIdx}-${block.type}`

        if (block.type === 'paragraph') {
          const text = String(block.text || '')
          const useDropCap = allowDropCap && !dropCapConsumed && isDropCapEligible(text)
          const useLeadOpening = allowDropCap && !dropCapConsumed && !useDropCap && isLeadAccentEligible(text)
          if (allowDropCap && !dropCapConsumed) dropCapConsumed = true
          const paraClass = useDropCap
            ? 'gazette-para is-dropcap'
            : useLeadOpening
              ? 'gazette-para is-lead-opening'
              : 'gazette-para'
          return h(
            'p',
            { key, className: paraClass },
            renderInlineRichText(h, text, { onCiteClick, onOpenDiff, paperLight }),
          )
        }

        if (block.type === 'subhead') {
          const subText = String(block.text || '')
          const subParts = splitEditorialHeadline(subText)
          const subTone = voiceMeta.tone || 'cerulean'
          return h(
            'h3',
            {
              key,
              className: subParts.block ? 'gazette-subhead prism-m4-combo is-md' : 'gazette-subhead',
              'data-gazette-block': 'subhead',
              'data-prism-tone': subTone,
            },
            subParts.block
              ? [
                  h('span', { key: 'b', className: 'prism-m4-block' }, subParts.block),
                  h('span', { key: 't', className: 'prism-m4-tail' }, subParts.tail),
                ]
              : subText,
          )
        }

        if (block.type === 'pullquote') {
          const renderArc = (pos) =>
            h(
              'svg',
              {
                className: `gazette-pq-arc ${pos}`,
                viewBox: '0 0 36 22',
                'aria-hidden': 'true',
              },
              h('path', { d: 'M2 18 C8 8, 18 4, 34 3' }),
              h('path', { d: 'M8 20 C14 12, 22 9, 32 8', opacity: 0.55 }),
            )
          return h(
            'blockquote',
            { key, className: 'gazette-pullquote', 'data-gazette-block': 'pullquote' },
            renderArc('is-tl'),
            h(
              'p',
              { className: 'gazette-pullquote-text' },
              renderInlineRichText(h, block.text || '', { onCiteClick, onOpenDiff, paperLight }),
            ),
            block.attribution ? h('cite', { className: 'gazette-pullquote-attr' }, `— ${block.attribution}`) : null,
            renderArc('is-br'),
          )
        }

        if (block.type === 'callout') {
          const variant = String(block.variant || 'note').toLowerCase()
          const customTitle = String(block.title || '').trim()
          const heading = customTitle || CALLOUT_LABELS[variant] || CALLOUT_LABELS.note
          const calloutTone = CALLOUT_TONES[variant] || 'cerulean'
          const calloutParts = splitEditorialHeadline(heading)
          const fallbackBadge = CALLOUT_SHORT_BADGES[variant] || CALLOUT_SHORT_BADGES.note
          const useAutoBadge = Boolean(!calloutParts.block && customTitle && customTitle !== fallbackBadge)
          const calloutBlock = calloutParts.block || (useAutoBadge ? fallbackBadge : heading)
          const calloutTail = calloutParts.block ? calloutParts.tail : useAutoBadge ? customTitle : ''
          const items = Array.isArray(block.items) ? block.items.filter(Boolean) : []
          return h(
            'aside',
            {
              key,
              className: `gazette-callout is-${variant}`,
              'data-gazette-block': 'callout',
              'data-gazette-callout': variant,
              'data-prism-tone': calloutTone,
            },
            h(
              'div',
              { className: 'gazette-callout-title prism-m4-combo is-sm', 'data-prism-tone': calloutTone },
              h('span', { className: 'prism-m4-block' }, calloutBlock),
              calloutTail ? h('span', { className: 'prism-m4-tail' }, calloutTail) : null,
            ),
            block.text
              ? h(
                  'p',
                  { className: 'gazette-callout-text' },
                  renderInlineRichText(h, block.text, { onCiteClick, onOpenDiff, paperLight }),
                )
              : null,
            items.length > 0
              ? h(
                  'ul',
                  { className: 'gazette-callout-list' },
                  items.map((it, iIdx) =>
                    h(
                      'li',
                      { key: `${key}-it-${iIdx}` },
                      renderInlineRichText(h, it, { onCiteClick, onOpenDiff, paperLight }),
                    ),
                  ),
                )
              : null,
          )
        }

        if (block.type === 'figure') {
          const figKind = String(block.kind || '').toLowerCase()
          const followingProseCols = countConsecutiveFollowingProseCols(blocks, bIdx)
          const hasEnoughProse = followingProseCols >= MIN_FLOAT_PROSE_COLS
          let shouldFloat = false
          if (floatingEnabled && hasEnoughProse) {
            if (figKind === 'concept-flow') {
              shouldFloat = shouldConceptFlowBeVertical(block)
            } else if (figKind === 'image' || figKind === 'doc-page') {
              const figRegion = normalizeFigureRegion(block.region)
              const figShapeKey = makeFigureShapeKey(rootPath, block.path, block.page, figRegion)
              const knownShape = figureShapes && figureShapes[figShapeKey]
              const defaultPortrait = figKind === 'doc-page' && figRegion === 'full'
              shouldFloat = knownShape ? knownShape === 'portrait' : defaultPortrait
            }
          }
          const floatMode = shouldFloat ? (floatOrdinal % 2 === 0 ? 'right' : 'left') : 'none'
          if (shouldFloat) floatOrdinal += 1

          return h(GazetteFigure, {
            key: `${key}-${block.path || block.chartKind || block.kind || ''}`,
            figure: block,
            rootPath,
            winId,
            scanStats: stats,
            spectrum,
            git,
            storyCommitHashes: (story && story.evidenceCommits) || [],
            accentColor,
            floatMode,
            onReportShape: onReportFigureShape,
          })
        }

        if (block.type === 'code') {
          return h(GazetteCodeBlock, {
            key,
            path: block.path || '',
            commit: block.commit || '',
            fromCommit: block.fromCommit || '',
            toCommit: block.toCommit || '',
            startLine: block.startLine || 0,
            endLine: block.endLine || 0,
            verifiedSource: Boolean(block.verifiedSource),
            lang: block.lang || '',
            snippet: block.snippet || '',
            highlightLines: block.highlightLines || [],
            caption: block.caption || '',
            paperLight,
            rootPath,
            onPreviewFile: (r, rel) => onPreviewFile(winId || '', joinFullPath(r || rootPath, rel)),
            onOpenDiff,
          })
        }

        if (block.type === 'equation') {
          return renderEquationBlock(h, block, key)
        }

        if (block.type === 'widget') {
          return h(GazetteSandboxWidget, {
            key,
            title: block.title || '交互演示',
            caption: block.caption || '',
            html: block.html || '',
            height: block.height || 300,
            paperLight,
            accentColor,
          })
        }

        return null
      }),
    )
  }

  function GazetteLensView({ win, winState, data, currentPath }) {
    const gazette = (data && data.gazette) || {}
    const editorial = gazette.editorialConfig || {
      mastheadTitle: '',
      narrativeStance: 'independent',
      toneStyle: 'auto',
      allowInteractiveWidgets: null,
      wishlist: [],
      blocklist: [],
      trackedPaths: [],
    }
    const currentIssue = gazette.currentIssue || null
    const issuesList = Array.isArray(gazette.issuesList) ? gazette.issuesList : []
    const rootPath = (data && data.rootPath) || currentPath || win.path || ''
    const isGenerating = Boolean(winState && winState.generating)

    const hostState = getState ? getState() || {} : {}
    const hostPaperMode = hostState.effectiveAppearance === 'light' ? 'light' : 'dark'

    const [editingMasthead, setEditingMasthead] = React.useState(false)
    const [mastheadDraft, setMastheadDraft] = React.useState('')
    const [onboardTip, setOnboardTip] = React.useState('')
    const [paperOverride, setPaperOverride] = React.useState(null)
    const [activePosterIdx, setActivePosterIdx] = React.useState(0)
    const [figureShapes, setFigureShapes] = React.useState({})
    const lastRootRef = React.useRef(rootPath)
    const lastIssueIdRef = React.useRef((currentIssue && currentIssue.id) || '')

    const effectivePaperMode = paperOverride || hostPaperMode
    const paperLight = effectivePaperMode === 'light'
    const togglePaperMode = () => {
      const nextMode = effectivePaperMode === 'light' ? 'dark' : 'light'
      setPaperOverride(nextMode === hostPaperMode ? null : nextMode)
    }

    React.useEffect(() => {
      if (lastRootRef.current !== rootPath) {
        lastRootRef.current = rootPath
        setEditingMasthead(false)
        setOnboardTip('')
        setActivePosterIdx(0)
        setFigureShapes({})
      }
    }, [rootPath])

    const currentIssueId = (currentIssue && currentIssue.id) || ''
    React.useEffect(() => {
      if (lastIssueIdRef.current !== currentIssueId) {
        lastIssueIdRef.current = currentIssueId
        setActivePosterIdx(0)
        setFigureShapes({})
      }
    }, [currentIssueId])

    const handleReportFigureShape = (shapeKey, shape) => {
      if (!shapeKey || !shape) return
      setFigureShapes((prev) =>
        prev && prev[shapeKey] === shape ? prev : Object.assign({}, prev, { [shapeKey]: shape }),
      )
    }

    const generateError = (winState && winState.generateError) || ''
    const renderErrorBanner = () =>
      generateError
        ? h(
            'div',
            { className: 'form-card prism-danger-card gazette-error-banner', 'data-gazette-error-banner': '1' },
            h(
              'div',
              { className: 'form-row' },
              h('span', null, `专属报道生成未完成：${generateError}`),
              h(
                'button',
                {
                  type: 'button',
                  className: 'prism-action-btn',
                  'data-gazette-action': 'open-diagnostics',
                  onClick: () => prismClient && prismClient.openSettings(win.id, 'diagnostics', 'gazette'),
                },
                '查看诊断',
              ),
            ),
          )
        : null

    if (winState && winState.blockedReason) {
      return h(
        'div',
        { className: 'prism-scroll' },
        h(
          'div',
          { className: 'prism-empty' },
          h('strong', null, '当前目录不支持开启专属报道'),
          h('span', { className: 'tree-stat' }, winState.error || '请进入具体项目或资料目录后再创刊。'),
        ),
      )
    }

    const launchPitch = (extraOpts = {}) => {
      if (!prismClient) return
      const opts = Object.assign({ path: rootPath }, extraOpts)
      const freshCommits = Array.isArray(gazette.freshCommits) ? gazette.freshCommits : []
      const gitObj = (data && data.git) || {}
      const loadedCommitCount = Math.max(
        freshCommits.length,
        Number(gazette.loadedCommitCount) ||
          Number(gitObj.loadedCommitCount) ||
          (Array.isArray(gitObj.commits) ? gitObj.commits.length : 0),
      )
      const hasMoreCommits = Boolean(
        gazette.hasMoreCommits !== undefined ? gazette.hasMoreCommits : gitObj.hasMoreCommits,
      )
      if (freshCommits.length > 0 && !opts.reprintCurrent && typeof prismClient.openGazetteScopePicker === 'function') {
        prismClient.openGazetteScopePicker(
          win.id,
          Object.assign({}, opts, {
            freshCommits,
            gitBranch: gazette.gitBranch || gitObj.branch || '',
            hasMoreCommits,
            loadedCommitCount,
          }),
        )
        return
      }
      if (typeof prismClient.startGazettePitch === 'function') {
        prismClient.startGazettePitch(win.id, opts)
      }
    }

    if (!currentIssue || !currentIssue.payload) {
      const stats = (data && data.stats) || { totalFiles: 0, totalDirs: 0 }
      const stanceLabel = STANCE_LABELS[editorial.narrativeStance] || STANCE_LABELS.independent
      const voiceId = normalizeClientGazetteVoice(editorial.toneStyle, 'auto')
      const voiceMeta = VOICE_META[voiceId] || VOICE_META.auto
      const cleanTip = String(onboardTip || '').trim()
      const coverTitle = editorial.mastheadTitle || `《${defaultBaseName(rootPath)} 专刊》`
      return h(
        'div',
        { className: 'prism-scroll gazette-scroll' },
        renderErrorBanner(),
        h(
          'section',
          { className: 'gazette-onboarding', 'data-gazette-onboarding': '1' },
          h(
            'div',
            { className: 'gazette-onboard-main' },
            h('span', { className: 'gazette-onboard-kicker prism-ed-slash' }, '专属报道编辑部 · 创刊预告'),
            h(
              'h2',
              { className: 'gazette-onboard-title prism-m4-combo is-xl', 'data-prism-tone': 'cerulean' },
              h('span', { className: 'prism-m4-block' }, coverTitle),
              h('span', { className: 'prism-m4-tail' }, '创刊待发行'),
            ),
            h(
              'div',
              { className: 'prism-m3-stack' },
              h('span', { className: 'prism-m3-lead' }, '零目录污染 · 原文逐行校验 · 自动匹配七大刊物'),
              h('div', { className: 'prism-m3-focus' }, '把整个工作区的演进写进一本专属杂志'),
              h(
                'p',
                { className: 'gazette-onboard-desc' },
                'AI 主编将结合目录内容自动匹配 7 大标杆刊物文风（NYT 特写 / 经济学人 / 科学画报 / 3b1b 直觉课 / 工程深潜 / Nature 通讯 / BetterPoster 路演展板），并在撰稿前交由你审定选题与素材。',
              ),
            ),
            h('input', {
              type: 'text',
              className: 'form-input gazette-onboard-tip',
              'data-gazette-onboard-tip': '1',
              placeholder: '可选：点名一句最想看的话题（如：用 3b1b 风格讲清楚核心状态机）',
              maxLength: 140,
              value: onboardTip,
              onChange: (e) => setOnboardTip((e && e.target && e.target.value) || ''),
            }),
            h(
              'div',
              { className: 'gazette-onboard-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'prism-action-btn primary',
                  'data-gazette-action': 'start-pitch',
                  disabled: isGenerating,
                  onClick: () => launchPitch(cleanTip ? { extraTopicTip: cleanTip } : {}),
                },
                isGenerating ? '采编中…' : '创刊采编第 1 期',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'prism-action-btn',
                  'data-gazette-action': 'fast-publish',
                  disabled: isGenerating,
                  onClick: () =>
                    prismClient &&
                    prismClient.fastPublishGazette(
                      win.id,
                      Object.assign({ path: rootPath }, cleanTip ? { extraTopicTip: cleanTip } : {}),
                    ),
                },
                '免审直出',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'prism-action-btn',
                  'data-gazette-action': 'open-editorial-settings',
                  onClick: () => prismClient && prismClient.openSettings(win.id, 'lens', 'gazette'),
                },
                '编辑部配置',
              ),
            ),
          ),
          h(
            'aside',
            { className: 'gazette-onboard-side' },
            h(
              'div',
              { className: 'prism-m1-lockup', 'data-prism-tone': 'cerulean' },
              h(
                'span',
                { className: 'prism-m1-num-wrap' },
                h('span', { className: 'prism-m1-shoulder' }, 'Edition'),
                h('span', { className: 'prism-m1-num' }, '01'),
              ),
              h('span', { className: 'prism-m1-bracket-box is-sm' }, '创刊号'),
            ),
            h(
              'div',
              { className: 'gazette-onboard-meta' },
              h('span', { className: 'gazette-onboard-meta-item' }, `目录文件 ${stats.totalFiles ?? 0} 项`),
              h('span', { className: 'gazette-onboard-meta-item' }, `叙事立场：${stanceLabel}`),
              h(
                'span',
                { className: 'gazette-onboard-meta-item' },
                `刊物文风：${voiceMeta.label} (${voiceMeta.badge})`,
              ),
            ),
            h('div', { className: 'gazette-onboard-colophon' }, 'DSH PRISM · GAZETTE'),
          ),
        ),
      )
    }

    const payload = currentIssue.payload || {}
    const leadStory = payload.leadStory || {}
    const columns = Array.isArray(payload.columns) ? payload.columns.slice(0, 3) : []
    const briefs = Array.isArray(payload.briefs) ? payload.briefs.slice(0, 8) : []
    const effectiveVoice = resolveConcreteVoice(payload.voiceStyle || currentIssue.toneStyle || editorial.toneStyle)
    const voiceMeta = VOICE_META[effectiveVoice] || VOICE_META.feature
    const mastheadText = editorial.mastheadTitle || payload.mastheadTitle || `《${defaultBaseName(rootPath)} 专刊》`
    const stanceLabel =
      STANCE_LABELS[currentIssue.narrativeStance || editorial.narrativeStance] || STANCE_LABELS.independent
    const issueDate = formatIssueDate(currentIssue.createdAt)
    const git = (data && data.git) || null
    const stats = (data && data.stats) || {}
    const spectrum = (data && data.spectrum) || []
    const selectedCommits = Array.isArray(payload.selectedCommits) ? payload.selectedCommits.filter(Boolean) : []
    const issueCommitRange =
      selectedCommits.length > 1
        ? {
            commit: '',
            fromCommit: selectedCommits[selectedCommits.length - 1],
            toCommit: selectedCommits[0],
          }
        : selectedCommits.length === 1
          ? { commit: selectedCommits[0], fromCommit: '', toCommit: '' }
          : null

    const handleOpenDiff =
      prismClient && typeof prismClient.openGitDiff === 'function'
        ? (opts = {}) => {
            const relPath = String(opts.relPath || opts.path || '').trim()
            const hasExplicitRev = Boolean(opts.commit || (opts.fromCommit && opts.toCommit))
            const resolvedCommit = hasExplicitRev
              ? opts.commit || ''
              : (issueCommitRange && issueCommitRange.commit) || ''
            const resolvedFrom = hasExplicitRev
              ? opts.fromCommit || ''
              : (issueCommitRange && issueCommitRange.fromCommit) || ''
            const resolvedTo = hasExplicitRev
              ? opts.toCommit || ''
              : (issueCommitRange && issueCommitRange.toCommit) || ''
            prismClient.openGitDiff(win.id, rootPath, {
              relPath,
              commit: resolvedCommit,
              fromCommit: resolvedFrom,
              toCommit: resolvedTo,
              startLine: Number(opts.startLine) || 0,
              endLine: Number(opts.endLine) || 0,
              label: opts.label || '',
            })
          }
        : null

    const commitLookup = new Map()
    for (const c of (git && git.commits) || []) {
      if (!c || !c.hash) continue
      commitLookup.set(String(c.hash).toLowerCase(), c)
      if (c.shortHash) commitLookup.set(String(c.shortHash).toLowerCase(), c)
    }

    const handleCiteClick = (story, refNum) => {
      const refs = Array.isArray(story && story.references) ? story.references : []
      const hit = refs.find((r) => Number(r.index) === Number(refNum)) || refs[Number(refNum) - 1]
      const fallbackPath =
        (hit && hit.path) ||
        (Array.isArray(story && story.evidencePaths) ? story.evidencePaths[Number(refNum) - 1] : '')
      if (fallbackPath) {
        onPreviewFile(win.id, joinFullPath(rootPath, fallbackPath))
      }
    }

    const renderEarPulse = ({ stats: st, spectrum: sp, git: gt, isEconomist }) =>
      h(
        'div',
        { className: 'gazette-ear-box gazette-ear-pulse' },
        h(
          'div',
          { className: 'gazette-ear-head' },
          isEconomist
            ? h(
                'div',
                { className: 'gazette-econ-bar', 'data-gazette-econ-tag': '1' },
                h('span', { className: 'gazette-econ-tag', style: { backgroundColor: '#E3120B' } }, 'DATA PULSE'),
              )
            : h(
                'div',
                {
                  className: 'gazette-ear-title prism-m4-combo is-sm',
                  'data-prism-tone': voiceMeta.tone === 'cerulean' ? 'sage' : 'cerulean',
                },
                h('span', { className: 'prism-m4-block' }, '目录脉搏'),
              ),
          gt && gt.branch ? h('span', { className: 'gazette-ear-branch' }, gt.branch) : null,
        ),
        h(
          'div',
          { className: 'gazette-pulse-grid' },
          h(
            'div',
            { className: 'gazette-pulse-stat' },
            h('span', { className: 'gazette-pulse-num' }, String((st && st.totalFiles) ?? 0)),
            h('span', { className: 'gazette-pulse-label' }, '目录文件'),
          ),
          h(
            'div',
            { className: 'gazette-pulse-stat' },
            h('span', { className: 'gazette-pulse-num' }, String(gazette.freshFileCount ?? 0)),
            h('span', { className: 'gazette-pulse-label' }, '待报新素材'),
          ),
          h(
            'div',
            { className: 'gazette-pulse-stat' },
            h('span', { className: 'gazette-pulse-num' }, (gt && gt.branch) || '—'),
            h('span', { className: 'gazette-pulse-label' }, 'Git 分支'),
          ),
        ),
        renderGazetteInfographic(h, {
          chartKind:
            gt && gt.present && Array.isArray(gt.commits) && gt.commits.length > 0 ? 'commit-pulse' : 'category-mix',
          git: gt,
          spectrum: sp,
          scanStats: st,
          accentColor: voiceMeta.accent,
          caption: gt && gt.present ? '近期代码演进波形' : '目录文件类型构成',
        }),
      )

    const renderBriefs = ({ briefs: brList, win: w, rootPath: rp, commitLookup: cl, isEconomist }) => {
      if (!Array.isArray(brList) || brList.length === 0) return null
      const seenBriefFiles = new Set()
      return h(
        'div',
        { className: 'gazette-ear-box gazette-briefs' },
        isEconomist
          ? h(
              'div',
              { className: 'gazette-econ-bar', 'data-gazette-econ-tag': '1' },
              h('span', { className: 'gazette-econ-tag', style: { backgroundColor: '#E3120B' } }, 'BRIEFS'),
            )
          : h(
              'div',
              { className: 'gazette-ear-title prism-m4-combo is-sm', 'data-prism-tone': 'ochre' },
              h('span', { className: 'prism-m4-block' }, '报眼快讯'),
              h('span', { className: 'prism-m4-tail' }, `${brList.length} 项变更`),
            ),
        brList.map((br, bIdx) => {
          const dedupPaths = (Array.isArray(br.evidencePaths) ? br.evidencePaths : []).filter((p) => {
            const k = String(p || '').toLowerCase()
            if (!k || seenBriefFiles.has(k)) return false
            seenBriefFiles.add(k)
            return true
          })
          return h(
            'div',
            { key: `brief-${bIdx}`, className: 'gazette-brief-item' },
            h('span', { className: 'gazette-brief-idx' }, String(bIdx + 1).padStart(2, '0')),
            h(
              'div',
              { className: 'gazette-brief-body' },
              h('div', { className: 'gazette-brief-title' }, br.title || `快讯 ${bIdx + 1}`),
              h(
                'p',
                { className: 'gazette-brief-text' },
                renderInlineRichText(h, br.text || '', { onOpenDiff: handleOpenDiff, paperLight }),
              ),
              renderEvidenceBar({
                win: w,
                rootPath: rp,
                evidencePaths: dedupPaths,
                evidenceCommits: br.evidenceCommits,
                commitLookup: cl,
                defaultCommitRange: issueCommitRange,
                onOpenDiff: handleOpenDiff,
              }),
            ),
          )
        }),
      )
    }

    const layouts = createGazetteLayouts({
      h,
      renderStoryBlocks: (opts) =>
        renderStoryBlocks(
          Object.assign({}, opts, {
            winId: win.id,
            figureShapes,
            onReportFigureShape: handleReportFigureShape,
            onOpenDiff: handleOpenDiff,
          }),
        ),
      renderEvidenceBar: (opts) =>
        renderEvidenceBar(
          Object.assign({}, opts, {
            defaultCommitRange: issueCommitRange,
            onOpenDiff: handleOpenDiff,
          }),
        ),
      renderEarPulse,
      renderBriefs,
      prismClient,
      onPreviewFile,
      stanceLabels: STANCE_LABELS,
    })

    const saveInlineMasthead = async () => {
      const clean = String(mastheadDraft || '')
        .trim()
        .slice(0, 48)
      setEditingMasthead(false)
      if (!clean || clean === mastheadText) return
      if (prismClient && typeof prismClient.saveGazetteEditorial === 'function') {
        await prismClient.saveGazetteEditorial(win.id, rootPath, { mastheadTitle: clean })
      }
    }

    const concreteVoices = GAZETTE_VOICE_OPTIONS.filter((v) => v.id !== 'auto')
    const paperToggleLabel = paperOverride
      ? paperLight
        ? '纸面：浅色（点此切暗夜）'
        : '纸面：暗夜（点此切浅色）'
      : paperLight
        ? '纸面：跟随浅色'
        : '纸面：跟随暗色'

    return h(
      'div',
      { className: 'prism-scroll gazette-scroll', 'data-gazette-layout': effectiveVoice },
      renderErrorBanner(),
      h(
        'article',
        {
          className: `gazette-sheet is-layout-${effectiveVoice}${paperLight ? ' is-paper-light' : ''}`,
          'data-gazette-issue-id': currentIssue.id || '',
          'data-gazette-layout': effectiveVoice,
          'data-gazette-paper': paperLight ? 'light' : 'dark',
          'data-gazette-paper-override': paperOverride || 'auto',
          style: { '--gazette-accent': voiceMeta.accent },
        },
        h(
          'div',
          { className: 'gazette-utility-bar' },
          h(
            'div',
            { className: 'gazette-utility-left' },
            issuesList.length > 0
              ? h(
                  'select',
                  {
                    className: 'form-select gazette-issue-select',
                    'data-gazette-issue-select': '1',
                    value: currentIssue.id || (issuesList[0] && issuesList[0].id) || '',
                    onChange: (e) => {
                      const nextId = e && e.target && e.target.value
                      if (nextId && prismClient && typeof prismClient.selectGazetteIssue === 'function') {
                        prismClient.selectGazetteIssue(win.id, rootPath, nextId)
                      }
                    },
                  },
                  issuesList.map((iss) => {
                    const issVoice = resolveConcreteVoice(iss.toneStyle)
                    const issMeta = VOICE_META[issVoice] || VOICE_META.feature
                    return h(
                      'option',
                      { key: iss.id, value: iss.id },
                      `${iss.issueLabel} · ${issMeta.label}${iss.createdAt ? ` (${formatIssueDate(iss.createdAt)})` : ''}`,
                    )
                  }),
                )
              : null,
            h(
              'select',
              {
                className: 'form-select gazette-reprint-select',
                'data-gazette-reprint-voice': '1',
                title: '换一种刊物文风重排本期，横向对比风格质感',
                value: '',
                disabled: isGenerating,
                onChange: (e) => {
                  const nextVoice = e && e.target && e.target.value
                  if (nextVoice && prismClient && typeof prismClient.startGazettePitch === 'function') {
                    prismClient.startGazettePitch(win.id, {
                      path: rootPath,
                      reprintCurrent: true,
                      toneStyle: nextVoice,
                    })
                  }
                },
              },
              h('option', { value: '' }, '换文风重排…'),
              concreteVoices.map((opt) => h('option', { key: opt.id, value: opt.id }, `${opt.label} (${opt.badge})`)),
            ),
            h(
              'button',
              {
                type: 'button',
                className: `prism-action-btn gazette-paper-toggle${paperOverride ? ' is-active' : ''}`,
                'data-gazette-action': 'toggle-paper-mode',
                title: paperLight ? '切换至暗夜阅读纸面' : '切换至纸感浅色阅读纸面',
                onClick: togglePaperMode,
              },
              paperToggleLabel,
            ),
          ),
          h(
            'div',
            { className: 'gazette-utility-right' },
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                'data-gazette-action': 'open-editorial-settings',
                onClick: () => prismClient && prismClient.openSettings(win.id, 'lens', 'gazette'),
              },
              '编辑部',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                'data-gazette-action': 'fast-publish',
                disabled: isGenerating,
                onClick: () => prismClient && prismClient.fastPublishGazette(win.id, { path: rootPath }),
              },
              '免审直出',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn primary',
                'data-gazette-action': 'start-pitch',
                disabled: isGenerating,
                onClick: () => launchPitch(),
              },
              isGenerating ? '采编中…' : '采编新一期',
            ),
          ),
        ),
        h(
          'div',
          { className: 'gazette-spread' },
          h(
            'header',
            { className: 'gazette-masthead' },
            h(
              'div',
              { className: 'gazette-masthead-brand' },
              h(
                'div',
                { className: 'gazette-masthead-meta-left' },
                h(
                  'span',
                  { className: 'prism-ed-slash gazette-style-tag' },
                  effectiveVoice === 'economist'
                    ? `THE ECONOMIST STYLE · ${stanceLabel}`
                    : `DSH 文件夹棱镜 · ${voiceMeta.label} · ${stanceLabel}`,
                ),
                payload.selectionMode === 'commits' && selectedCommits.length > 0
                  ? h(
                      'span',
                      {
                        className: 'gazette-scope-pill',
                        'data-gazette-issue-scope': 'commits',
                        title: `本期 Commit 专刊范围：${selectedCommits.join(', ')}`,
                      },
                      `${selectedCommits
                        .slice(0, 2)
                        .map((s) => String(s).slice(0, 7))
                        .join('..')}${selectedCommits.length > 2 ? ` +${selectedCommits.length - 2}` : ''}`,
                    )
                  : null,
                payload.inProgress === true
                  ? h(
                      'span',
                      {
                        className: 'gazette-live-serial-pill',
                        'data-gazette-in-progress': '1',
                        title: '已成稿报道可立即阅读，其余报道正在并行采编中，出稿后原地自动补全',
                      },
                      `并行连载中 · 已可读 ${Number(payload.completedStoryCount) || 1}/${Number(payload.totalStoryCount) || 1 + columns.length} 篇`,
                    )
                  : null,
              ),
              editingMasthead
                ? h('input', {
                    type: 'text',
                    className: 'form-input gazette-masthead-input',
                    'data-gazette-masthead-edit': '1',
                    autoFocus: true,
                    maxLength: 48,
                    value: mastheadDraft,
                    onChange: (e) => setMastheadDraft((e && e.target && e.target.value) || ''),
                    onBlur: saveInlineMasthead,
                    onKeyDown: (e) => {
                      if (e && e.key === 'Enter') saveInlineMasthead()
                      if (e && e.key === 'Escape') setEditingMasthead(false)
                    },
                  })
                : h(
                    'h1',
                    {
                      className: 'gazette-masthead-title',
                      'data-gazette-masthead': '1',
                      title: '点击自定义报纸刊名（持久化保存）',
                      onClick: () => {
                        setMastheadDraft(mastheadText)
                        setEditingMasthead(true)
                      },
                    },
                    voiceMeta.ribbonTitle ? h('span', { className: 'prism-hl-ribbon' }, mastheadText) : mastheadText,
                  ),
              payload.editionSummary
                ? h('div', { className: 'gazette-edition-summary' }, payload.editionSummary)
                : null,
            ),
            h(
              'div',
              { className: 'gazette-corner-stamp' },
              h('span', { className: 'gazette-corner-stamp-top' }, voiceMeta.label),
              h(
                'span',
                { className: 'gazette-corner-stamp-num gazette-issue-tag' },
                currentIssue.issueLabel || 'NO.01',
              ),
              issueDate ? h('span', { className: 'gazette-corner-stamp-date gazette-date' }, issueDate) : null,
            ),
          ),
          layouts.renderVoiceBody({
            voiceStyle: effectiveVoice,
            payload,
            leadStory,
            columns,
            briefs,
            currentIssue,
            gazette,
            stats,
            spectrum,
            git,
            win,
            rootPath,
            commitLookup,
            paperLight,
            accentColor: voiceMeta.accent,
            activePosterIdx,
            setActivePosterIdx,
            onCiteClick: handleCiteClick,
          }),
        ),
      ),
    )
  }

  function GazetteSettingsPaneComponent(props) {
    const ph = props.h || h
    const PReact = props.React || React
    const modal = props.modal || {}
    const hasFolderContext = Boolean(props.hasFolderContext)
    const globalSettings = props.globalSettings || {}
    const client = props.prismClient || prismClient
    const winState = props.winState || {}
    const rawWinData = (winState && winState.data) || null
    const matchesModalPath = Boolean(
      rawWinData &&
      (!rawWinData.rootPath ||
        !modal.path ||
        normalizePrismClientKey(rawWinData.rootPath) === normalizePrismClientKey(modal.path)),
    )
    const fallbackEditorial =
      matchesModalPath && rawWinData && rawWinData.gazette && rawWinData.gazette.editorialConfig
        ? rawWinData.gazette.editorialConfig
        : null
    const edSeed = (modal && modal.gazetteEditorial) ||
      fallbackEditorial || {
        mastheadTitle: '',
        narrativeStance: 'independent',
        toneStyle: 'auto',
        allowInteractiveWidgets: null,
        editorialDepth: 'deep',
        customEditorialNotes: '',
        wishlist: [],
        blocklist: [],
        trackedPaths: [],
      }

    const encodeWidgetPref = (val) => (val === true ? 'on' : val === false ? 'off' : 'auto')
    const decodeWidgetPref = (str) => (str === 'on' ? true : str === 'off' ? false : null)
    const normalizeDepthPref = (val) => (String(val || '').toLowerCase() === 'fast' ? 'fast' : 'deep')

    const [mastheadTitle, setMastheadTitle] = PReact.useState(edSeed.mastheadTitle || '')
    const [narrativeStance, setNarrativeStance] = PReact.useState(edSeed.narrativeStance || 'independent')
    const [toneStyle, setToneStyle] = PReact.useState(normalizeClientGazetteVoice(edSeed.toneStyle, 'auto'))
    const [widgetPref, setWidgetPref] = PReact.useState(encodeWidgetPref(edSeed.allowInteractiveWidgets))
    const [editorialDepth, setEditorialDepth] = PReact.useState(normalizeDepthPref(edSeed.editorialDepth))
    const [customEditorialNotes, setCustomEditorialNotes] = PReact.useState(String(edSeed.customEditorialNotes || ''))
    const [wishlist, setWishlist] = PReact.useState(Array.isArray(edSeed.wishlist) ? edSeed.wishlist.slice() : [])
    const [blocklist, setBlocklist] = PReact.useState(Array.isArray(edSeed.blocklist) ? edSeed.blocklist.slice() : [])
    const [trackedPaths, setTrackedPaths] = PReact.useState(
      Array.isArray(edSeed.trackedPaths) ? edSeed.trackedPaths.slice() : [],
    )
    const [globalBlocklist, setGlobalBlocklist] = PReact.useState(
      Array.isArray(globalSettings.gazetteGlobalBlocklist) ? globalSettings.gazetteGlobalBlocklist.slice() : [],
    )
    const [newWishTopic, setNewWishTopic] = PReact.useState('')
    const [newWishPersistent, setNewWishPersistent] = PReact.useState(false)
    const [newTrackInput, setNewTrackInput] = PReact.useState('')
    const [newBlockInput, setNewBlockInput] = PReact.useState('')
    const [newGlobalBlockInput, setNewGlobalBlockInput] = PReact.useState('')

    const syncKey = [
      modal.winId || '',
      modal.path || '',
      hasFolderContext ? 'folder' : 'global',
      modal.loading ? 'loading' : 'ready',
      edSeed.updatedAt || '',
      edSeed.mastheadTitle || '',
      edSeed.narrativeStance || '',
      edSeed.toneStyle || '',
      String(edSeed.allowInteractiveWidgets),
      normalizeDepthPref(edSeed.editorialDepth),
      String(edSeed.customEditorialNotes || ''),
      JSON.stringify(edSeed.wishlist || []),
      JSON.stringify(edSeed.blocklist || []),
      JSON.stringify(edSeed.trackedPaths || []),
      JSON.stringify(globalSettings.gazetteGlobalBlocklist || []),
    ].join('|')
    const lastSyncKeyRef = PReact.useRef(syncKey)

    PReact.useEffect(() => {
      if (lastSyncKeyRef.current === syncKey) return
      lastSyncKeyRef.current = syncKey
      setMastheadTitle(edSeed.mastheadTitle || '')
      setNarrativeStance(edSeed.narrativeStance || 'independent')
      setToneStyle(normalizeClientGazetteVoice(edSeed.toneStyle, 'auto'))
      setWidgetPref(encodeWidgetPref(edSeed.allowInteractiveWidgets))
      setEditorialDepth(normalizeDepthPref(edSeed.editorialDepth))
      setCustomEditorialNotes(String(edSeed.customEditorialNotes || ''))
      setWishlist(Array.isArray(edSeed.wishlist) ? edSeed.wishlist.slice() : [])
      setBlocklist(Array.isArray(edSeed.blocklist) ? edSeed.blocklist.slice() : [])
      setTrackedPaths(Array.isArray(edSeed.trackedPaths) ? edSeed.trackedPaths.slice() : [])
      setGlobalBlocklist(
        Array.isArray(globalSettings.gazetteGlobalBlocklist) ? globalSettings.gazetteGlobalBlocklist.slice() : [],
      )
      setNewWishTopic('')
      setNewTrackInput('')
      setNewBlockInput('')
      setNewGlobalBlockInput('')
    }, [syncKey])

    if (!hasFolderContext) {
      return ph(
        'div',
        { className: 'form-card' },
        ph('strong', null, '全局默认话题黑名单（适用于所有目录的专属报道）'),
        ph(
          'div',
          { className: 'form-row' },
          ph('input', {
            type: 'text',
            className: 'form-input',
            placeholder: '输入不希望报道的话题关键词（如：依赖升级、日志归档）',
            value: newGlobalBlockInput,
            onChange: (e) => setNewGlobalBlockInput((e && e.target && e.target.value) || ''),
          }),
          ph(
            'button',
            {
              type: 'button',
              className: 'prism-action-btn',
              onClick: () => {
                const v = String(newGlobalBlockInput || '').trim()
                if (!v || globalBlocklist.includes(v)) return
                setGlobalBlocklist(globalBlocklist.concat([v]))
                setNewGlobalBlockInput('')
              },
            },
            '+ 添加',
          ),
        ),
        ph(
          'div',
          { className: 'prism-preset-chips' },
          globalBlocklist.length === 0
            ? ph('span', { className: 'tree-stat' }, '暂无全局黑名单关键词')
            : globalBlocklist.map((kw) =>
                ph(
                  'span',
                  { key: kw, className: 'prism-pill' },
                  kw,
                  ph(
                    'button',
                    {
                      type: 'button',
                      className: 'prism-pill-x',
                      onClick: () => setGlobalBlocklist(globalBlocklist.filter((item) => item !== kw)),
                    },
                    '×',
                  ),
                ),
              ),
        ),
        ph(
          'div',
          { className: 'form-row' },
          ph('span', { className: 'tree-stat' }, '单目录可在自己的编辑部配置中追加专属黑名单与点名选题'),
          ph(
            'button',
            {
              type: 'button',
              className: 'prism-action-btn primary',
              'data-gazette-action': 'save-global-blocklist',
              onClick: () =>
                client &&
                typeof client.saveGlobalSettings === 'function' &&
                client.saveGlobalSettings({ gazetteGlobalBlocklist: globalBlocklist }),
            },
            '保存全局黑名单',
          ),
        ),
      )
    }

    return [
      ph(
        'div',
        { key: 'gazette-ed-core', className: 'form-card' },
        ph('strong', null, '报刊刊头、标杆文风与交互组件'),
        ph(
          'div',
          { className: 'form-row' },
          ph('span', null, '自定义报纸刊名'),
          ph('input', {
            type: 'text',
            className: 'form-input',
            'data-gazette-set-masthead': '1',
            placeholder: '留空则由主编首次创刊时自动拟定',
            maxLength: 48,
            value: mastheadTitle,
            onChange: (e) => setMastheadTitle((e && e.target && e.target.value) || ''),
          }),
        ),
        ph(
          'div',
          { className: 'form-row' },
          ph('span', null, '默认叙事立场'),
          ph(
            'select',
            {
              className: 'form-select',
              'data-gazette-set-stance': '1',
              value: narrativeStance,
              onChange: (e) => setNarrativeStance((e && e.target && e.target.value) || 'independent'),
            },
            GAZETTE_STANCE_OPTIONS.map((opt) =>
              ph('option', { key: opt.id, value: opt.id }, `${opt.label} — ${opt.desc}`),
            ),
          ),
        ),
        ph(
          'div',
          { className: 'form-row' },
          ph('span', null, '刊物文风流派'),
          ph(
            'select',
            {
              className: 'form-select',
              'data-gazette-set-tone': '1',
              value: toneStyle,
              onChange: (e) => setToneStyle((e && e.target && e.target.value) || 'auto'),
            },
            GAZETTE_VOICE_OPTIONS.map((opt) =>
              ph('option', { key: opt.id, value: opt.id }, `${opt.label} (${opt.badge}) — ${opt.desc}`),
            ),
          ),
        ),
        ph(
          'div',
          { className: 'form-row' },
          ph('span', null, '离线交互 HTML 演示组件'),
          ph(
            'select',
            {
              className: 'form-select',
              'data-gazette-set-widgets': '1',
              value: widgetPref,
              onChange: (e) => setWidgetPref((e && e.target && e.target.value) || 'auto'),
            },
            ph('option', { value: 'auto' }, '跟随流派默认（3b1b / 科学画报 / 工程深潜 默认开启）'),
            ph('option', { value: 'on' }, '强制开启（所有流派均允许沙盒交互演示）'),
            ph('option', { value: 'off' }, '强制关闭（仅使用矢量图解与实图）'),
          ),
        ),
        ph(
          'div',
          { className: 'form-row' },
          ph('span', null, '采编深度模式'),
          ph(
            'select',
            {
              className: 'form-select',
              'data-gazette-set-depth': '1',
              value: editorialDepth,
              onChange: (e) => setEditorialDepth(normalizeDepthPref(e && e.target && e.target.value)),
            },
            ph('option', { value: 'deep' }, '深度编辑部模式（推荐）— 只读采风 + 并行撰稿 + 主编最多 2 轮终审'),
            ph('option', { value: 'fast' }, '快速单轮模式 — 轻量单次成稿，耗时更短'),
          ),
        ),
        ph(
          'div',
          { className: 'form-row gazette-custom-notes-row' },
          ph('span', null, '自定义写作偏好'),
          ph('textarea', {
            className: 'form-input gazette-custom-notes-input',
            'data-gazette-set-custom-notes': '1',
            rows: 3,
            maxLength: 1000,
            placeholder: '可选：写给主编与记者的长期写作要求（如：多讲真实代价与边界条件，少用抽象形容词）',
            value: customEditorialNotes,
            onChange: (e) => setCustomEditorialNotes((e && e.target && e.target.value) || ''),
          }),
        ),
      ),
      ph(
        'div',
        { key: 'gazette-ed-wishlist', className: 'form-card' },
        ph('strong', null, '点名选题单（高优先级满足，默认出刊后归档）'),
        ph(
          'div',
          { className: 'form-row' },
          ph('input', {
            type: 'text',
            className: 'form-input',
            placeholder: '想看什么报道？（例如：追踪调度器性能重构）',
            value: newWishTopic,
            onChange: (e) => setNewWishTopic((e && e.target && e.target.value) || ''),
          }),
          ph(
            'label',
            { className: 'prism-check-label' },
            ph('input', {
              type: 'checkbox',
              checked: newWishPersistent,
              onChange: (e) => setNewWishPersistent(Boolean(e && e.target && e.target.checked)),
            }),
            '长期常驻',
          ),
          ph(
            'button',
            {
              type: 'button',
              className: 'prism-action-btn',
              onClick: () => {
                const topic = String(newWishTopic || '').trim()
                if (!topic) return
                setWishlist(
                  wishlist.concat([
                    {
                      id: `wish-${Date.now()}-${wishlist.length + 1}`,
                      topic,
                      persistent: newWishPersistent,
                      targetPaths: [],
                    },
                  ]),
                )
                setNewWishTopic('')
              },
            },
            '+ 添加点名',
          ),
        ),
        wishlist.length === 0
          ? ph('span', { className: 'tree-stat' }, '暂无点名选题')
          : wishlist.map((item) =>
              ph(
                'div',
                { key: item.id, className: 'form-row' },
                ph('span', null, `${item.persistent ? '📌 [常驻]' : '🎯 [单期]'} ${item.topic}`),
                ph(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-icon-btn',
                    onClick: () => setWishlist(wishlist.filter((w) => w.id !== item.id)),
                  },
                  '✕',
                ),
              ),
            ),
      ),
      ph(
        'div',
        { key: 'gazette-ed-lists', className: 'form-card' },
        ph('strong', null, '持续追踪路径（📌）与话题黑名单（🚫）'),
        ph(
          'div',
          { className: 'form-row' },
          ph('input', {
            type: 'text',
            className: 'form-input',
            placeholder: '添加持续追踪的相对路径（如：docs/paper.pdf 或 src/core）',
            value: newTrackInput,
            onChange: (e) => setNewTrackInput((e && e.target && e.target.value) || ''),
          }),
          ph(
            'button',
            {
              type: 'button',
              className: 'prism-action-btn',
              onClick: () => {
                const p = String(newTrackInput || '').trim()
                if (!p || trackedPaths.includes(p)) return
                setTrackedPaths(trackedPaths.concat([p]))
                setNewTrackInput('')
              },
            },
            '+ 追踪',
          ),
        ),
        ph(
          'div',
          { className: 'prism-preset-chips' },
          trackedPaths.length === 0
            ? ph('span', { className: 'tree-stat' }, '暂无持续追踪文件/子目录')
            : trackedPaths.map((tp) =>
                ph(
                  'span',
                  { key: tp, className: 'prism-pill' },
                  `📌 ${tp}`,
                  ph(
                    'button',
                    {
                      type: 'button',
                      className: 'prism-pill-x',
                      onClick: () => setTrackedPaths(trackedPaths.filter((x) => x !== tp)),
                    },
                    '×',
                  ),
                ),
              ),
        ),
        ph(
          'div',
          { className: 'form-row' },
          ph('input', {
            type: 'text',
            className: 'form-input',
            placeholder: '添加本目录话题黑名单关键词（如：格式调整、锁文件）',
            value: newBlockInput,
            onChange: (e) => setNewBlockInput((e && e.target && e.target.value) || ''),
          }),
          ph(
            'button',
            {
              type: 'button',
              className: 'prism-action-btn',
              onClick: () => {
                const b = String(newBlockInput || '').trim()
                if (!b || blocklist.includes(b)) return
                setBlocklist(blocklist.concat([b]))
                setNewBlockInput('')
              },
            },
            '+ 屏蔽',
          ),
        ),
        ph(
          'div',
          { className: 'prism-preset-chips' },
          blocklist.length === 0
            ? ph('span', { className: 'tree-stat' }, '暂无本目录黑名单')
            : blocklist.map((bk) =>
                ph(
                  'span',
                  { key: bk, className: 'prism-pill' },
                  `🚫 ${bk}`,
                  ph(
                    'button',
                    {
                      type: 'button',
                      className: 'prism-pill-x',
                      onClick: () => setBlocklist(blocklist.filter((x) => x !== bk)),
                    },
                    '×',
                  ),
                ),
              ),
        ),
        ph(
          'div',
          { className: 'form-row' },
          ph('span', { className: 'tree-stat' }, '保存后将立即应用于下一次选题侦察与发稿'),
          ph(
            'button',
            {
              type: 'button',
              className: 'prism-action-btn primary',
              'data-gazette-action': 'save-editorial',
              onClick: () =>
                client &&
                typeof client.saveGazetteEditorial === 'function' &&
                client.saveGazetteEditorial(modal.winId, modal.path, {
                  mastheadTitle,
                  narrativeStance,
                  toneStyle,
                  allowInteractiveWidgets: decodeWidgetPref(widgetPref),
                  editorialDepth,
                  customEditorialNotes,
                  wishlist,
                  blocklist,
                  trackedPaths,
                }),
            },
            '保存编辑部配置',
          ),
        ),
      ),
    ]
  }

  function renderCanvas(ctx) {
    return h(GazetteLensView, ctx)
  }

  function renderSettingsPane(ctx) {
    return h(GazetteSettingsPaneComponent, ctx)
  }

  const descriptor = Object.freeze({
    id: DEFAULT_GAZETTE_LENS.id,
    title: DEFAULT_GAZETTE_LENS.title,
    icon: DEFAULT_GAZETTE_LENS.icon,
    color: DEFAULT_GAZETTE_LENS.color,
    rgb: DEFAULT_GAZETTE_LENS.rgb,
    bandStart: DEFAULT_GAZETTE_LENS.bandStart,
    bandEnd: DEFAULT_GAZETTE_LENS.bandEnd,
    order: DEFAULT_GAZETTE_LENS.order,
    render: renderCanvas,
    renderSettingsPane,
  })

  return {
    descriptor,
    renderCanvas,
    renderSettingsPane,
  }
}

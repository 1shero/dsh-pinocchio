/**
 * Client rich rendering primitives for Gazette V2:
 * - Smart Drop-Cap guard (`isDropCapEligible` — never drops digits or quotes)
 * - Lightweight safe inline rich text parser (`code` & $math$ protected before **bold** / *italic* / [^1])
 * - Display equation block consuming plugin-wide shared `src/markdown/math.js` (KaTeX MathML)
 * - Shiki syntax-highlighted code block honoring dark / paper-light reading mode & highlighted lines
 * - Lossless v1 (`paragraphs` + `figures` + `pullQuote`) -> v2 `blocks[]` normalizer
 *
 * Zero module-level mutable state.
 */
import { protectMarkdownMath, renderMathNode, splitTextWithMath } from '../../markdown/math.js'

const DROP_CAP_CHAR_RE = /^[A-Za-z]/
const CJK_LEAD_CHAR_RE = /^[\u4e00-\u9fff]/
const MATH_SENTINEL_RE = /\uE000FMMATH([DI])(\d+)\uE001/g

/**
 * Only ASCII Latin letters receive Western 2-line Drop-Cap styling.
 * CJK ideographs (especially thin strokes like `一`), digits (`2026`), quotes (`「“"`),
 * brackets, and inline formatting tokens are excluded so Chinese typography stays crisp.
 */
export function isDropCapEligible(text) {
  const trimmed = String(text == null ? '' : text).trimStart()
  if (!trimmed) return false
  return DROP_CAP_CHAR_RE.test(trimmed)
}

/**
 * Leading CJK ideographs on editorial lead paragraphs receive a refined vertical accent
 * lead-in bar (`.is-lead-opening`) instead of oversized Western Drop-Cap.
 */
export function isLeadAccentEligible(text) {
  const trimmed = String(text == null ? '' : text)
    .trimStart()
    .replace(/^(?:\*{1,2}|==)/, '')
  if (!trimmed) return false
  return CJK_LEAD_CHAR_RE.test(trimmed)
}

function defaultBaseName(relPath) {
  const parts = String(relPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : String(relPath || '')
}

export function parseClientInlineDiff(rawTarget, rawLabel = '') {
  let target = String(rawTarget || '').trim()
  const label = String(rawLabel || '').trim()
  if (!target) return null
  let startLine = 0
  let endLine = 0
  const hashIdx = target.lastIndexOf('#')
  if (hashIdx > 0) {
    const frag = target.slice(hashIdx + 1).trim()
    const m = /^L?(\d+)(?:\s*[-–]\s*L?(\d+))?$/i.exec(frag)
    if (m) {
      startLine = Math.max(1, Number.parseInt(m[1], 10) || 0)
      endLine = m[2] ? Math.max(startLine, Number.parseInt(m[2], 10) || startLine) : startLine
      target = target.slice(0, hashIdx).trim()
    }
  }
  let commit = ''
  let fromCommit = ''
  let toCommit = ''
  const atIdx = target.lastIndexOf('@')
  if (atIdx > 0) {
    const rev = target.slice(atIdx + 1).trim()
    const rm = /^([0-9a-f]{6,40})\.\.([0-9a-f]{6,40})$/i.exec(rev)
    if (rm) {
      fromCommit = rm[1]
      toCommit = rm[2]
      target = target.slice(0, atIdx).trim()
    } else if (/^[0-9a-f]{6,40}$/i.test(rev)) {
      commit = rev
      target = target.slice(0, atIdx).trim()
    }
  }
  const relPath = target
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '')
  if (!relPath || relPath.split('/').includes('..')) return null
  return { relPath, commit, fromCommit, toCommit, startLine, endLine, label }
}

/**
 * Parse Gazette inline markup without raw HTML injection:
 * Protects inline code, `[[diff:...]]` pills & `$...$` / `$$...$$` math BEFORE `**bold**` / `*italic*` so
 * `$a * b$ and $c * d$` is never split into `<em>` and `**bold $E=mc^2$**` renders both bold & MathML.
 */
export function renderInlineRichText(h, text, options = {}) {
  const source = String(text == null ? '' : text)
  if (!source) return []
  const onCiteClick = typeof options.onCiteClick === 'function' ? options.onCiteClick : null
  const onOpenDiff = typeof options.onOpenDiff === 'function' ? options.onOpenDiff : null
  const { text: protectedText, stash } = protectMarkdownMath(source)
  let seq = 0

  const expandTextOrSentinels = (slice) => {
    if (!slice) return []
    const out = []
    if (stash.length > 0 && slice.includes('\uE000FMMATH')) {
      let last = 0
      MATH_SENTINEL_RE.lastIndex = 0
      let m = MATH_SENTINEL_RE.exec(slice)
      while (m !== null) {
        if (m.index > last) out.push(...expandPlain(slice.slice(last, m.index)))
        const entry = stash[Number(m[2])]
        if (entry) {
          out.push(renderMathNode(h, entry.value, { displayMode: Boolean(entry.display), key: `gm-${(seq += 1)}` }))
        } else {
          out.push(m[0])
        }
        last = m.index + m[0].length
        m = MATH_SENTINEL_RE.exec(slice)
      }
      if (last < slice.length) out.push(...expandPlain(slice.slice(last)))
      return out
    }
    return expandPlain(slice)
  }

  const expandPlain = (plain) => {
    if (!plain) return []
    const segs = splitTextWithMath(plain)
    const out = []
    for (const seg of segs) {
      if (seg.type === 'math') {
        out.push(renderMathNode(h, seg.value, { displayMode: Boolean(seg.display), key: `gm-${(seq += 1)}` }))
      } else if (seg.value) {
        out.push(seg.value)
      }
    }
    return out
  }

  const parseSegment = (segment, depth = 0) => {
    const nodes = []
    const tokenRe =
      /(\[\[diff:([^\]|]+?)(?:\|([^\]]*))?\]\]|`[^`\n]+`|==(?:`[^`\n]+`|[^\s=`\n])(?:(?:`[^`\n]+`|[^=`\n]|=(?!=))*(?:`[^`\n]+`|[^\s=`\n]))?==|\*\*(?:`[^`\n]+`|[^*`\n]|\*(?!\*))+\*\*|\*(?!\*)(?:`[^`\n]+`|\*\*(?:`[^`\n]+`|[^*`\n])+\*\*|[^*`\n])+\*|\[\^(\d{1,2})\])/g
    let last = 0
    let match = tokenRe.exec(segment)
    while (match !== null) {
      if (match.index > last) {
        nodes.push(...expandTextOrSentinels(segment.slice(last, match.index)))
      }
      const raw = match[0]
      const key = `gr-${(seq += 1)}`
      if (match[2]) {
        const parsedDiff = parseClientInlineDiff(match[2], match[3] || '')
        if (parsedDiff) {
          const linePart =
            parsedDiff.startLine > 0
              ? parsedDiff.endLine > parsedDiff.startLine
                ? `:L${parsedDiff.startLine}–${parsedDiff.endLine}`
                : `:L${parsedDiff.startLine}`
              : ''
          const displayLabel = parsedDiff.label || `${defaultBaseName(parsedDiff.relPath)}${linePart}`
          const revHint =
            parsedDiff.fromCommit && parsedDiff.toCommit
              ? ` @${parsedDiff.fromCommit.slice(0, 7)}..${parsedDiff.toCommit.slice(0, 7)}`
              : parsedDiff.commit
                ? ` @${parsedDiff.commit.slice(0, 7)}`
                : ''
          nodes.push(
            h(
              'button',
              {
                key,
                type: 'button',
                className: 'gazette-inline-diff-pill',
                'data-gazette-inline-diff': parsedDiff.relPath,
                'data-gazette-diff-start': parsedDiff.startLine > 0 ? String(parsedDiff.startLine) : undefined,
                title: `查看局部 Diff：${parsedDiff.relPath}${revHint}${linePart}`,
                onClick: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  if (onOpenDiff) onOpenDiff(parsedDiff)
                },
              },
              `⎇ ${displayLabel}`,
            ),
          )
        } else {
          nodes.push(match[3] || raw)
        }
      } else if (raw.startsWith('`')) {
        nodes.push(h('code', { key, className: 'gazette-inline-code' }, raw.slice(1, -1)))
      } else if (raw.startsWith('==')) {
        const inner = raw.slice(2, -2)
        nodes.push(
          h(
            'mark',
            { key, className: 'gazette-inline-under' },
            depth < 2 ? parseSegment(inner, depth + 1) : expandTextOrSentinels(inner),
          ),
        )
      } else if (raw.startsWith('**')) {
        const inner = raw.slice(2, -2)
        nodes.push(
          h(
            'strong',
            { key, className: 'gazette-inline-strong' },
            depth < 2 ? parseSegment(inner, depth + 1) : expandTextOrSentinels(inner),
          ),
        )
      } else if (raw.startsWith('*')) {
        const inner = raw.slice(1, -1)
        nodes.push(
          h(
            'em',
            { key, className: 'gazette-inline-em' },
            depth < 2 ? parseSegment(inner, depth + 1) : expandTextOrSentinels(inner),
          ),
        )
      } else if (match[4]) {
        const refNum = Number(match[4])
        nodes.push(
          h(
            'button',
            {
              key,
              type: 'button',
              className: 'gazette-cite-sup',
              'data-gazette-cite': String(refNum),
              title: `跳转至参考文献 [${refNum}]`,
              onClick: (event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                if (onCiteClick) onCiteClick(refNum)
              },
            },
            `[${refNum}]`,
          ),
        )
      } else {
        nodes.push(raw)
      }
      last = match.index + raw.length
      match = tokenRe.exec(segment)
    }
    if (last < segment.length) {
      nodes.push(...expandTextOrSentinels(segment.slice(last)))
    }
    return nodes
  }

  return parseSegment(protectedText)
}

/** Render a standalone centered display equation block via shared KaTeX MathML. */
export function renderEquationBlock(h, block = {}, key = undefined) {
  const tex = String(block.tex || block.latex || '').trim()
  const caption = String(block.caption || '').trim()
  return h(
    'figure',
    { key, className: 'gazette-equation', 'data-gazette-block': 'equation' },
    renderMathNode(h, tex, { displayMode: true, className: 'gazette-equation-math' }),
    caption ? h('figcaption', { className: 'gazette-figure-caption' }, caption) : null,
  )
}

/**
 * Lossless adapter converting stored `schemaVersion: 1` stories (`paragraphs[]`, `figures[]`, `pullQuote`)
 * into unified `schemaVersion: 2` `blocks[]` flow.
 */
export function normalizeStoryBlocks(story) {
  if (!story || typeof story !== 'object') return []
  if (Array.isArray(story.blocks) && story.blocks.length > 0) {
    return story.blocks.filter((b) => b && typeof b === 'object' && b.type)
  }
  const blocks = []
  const paras = Array.isArray(story.paragraphs) ? story.paragraphs.filter(Boolean) : []
  const figs = Array.isArray(story.figures) ? story.figures.filter(Boolean) : []
  if (figs[0]) blocks.push(Object.assign({ type: 'figure' }, figs[0]))
  for (let i = 0; i < paras.length; i += 1) {
    blocks.push({ type: 'paragraph', text: paras[i] })
    if (i === 1 && figs[1]) blocks.push(Object.assign({ type: 'figure' }, figs[1]))
  }
  for (let j = 2; j < figs.length; j += 1) {
    blocks.push(Object.assign({ type: 'figure' }, figs[j]))
  }
  if (story.pullQuote) {
    blocks.push({ type: 'pullquote', text: story.pullQuote })
  }
  return blocks
}

/**
 * Factory creating the Gazette Shiki syntax-highlighted code block component.
 * Reuses the plugin-wide singleton `highlighter` with explicit dark / paper-light theme switching,
 * including per-line Shiki highlighting via `highlightLines` when `highlightLines` is specified.
 */
export function createGazetteCodeBlock(deps = {}) {
  const h = deps.h
  const React = deps.React
  const highlighter = deps.highlighter || null
  const copyText = typeof deps.copyText === 'function' ? deps.copyText : null
  const onPreviewFile = typeof deps.onPreviewFile === 'function' ? deps.onPreviewFile : null

  return function GazetteCodeBlock(props) {
    const snippet = String(props.snippet || '')
    const lang = String(props.lang || '').trim()
    const relPath = String(props.path || '').trim()
    const caption = String(props.caption || '').trim()
    const paperLight = Boolean(props.paperLight)
    const rootPath = String(props.rootPath || '')
    const startLine =
      Number.isFinite(Number(props.startLine)) && Number(props.startLine) >= 1 ? Math.floor(Number(props.startLine)) : 0
    const baseLine = startLine >= 1 ? startLine : 1
    const lines = snippet.split('\n')
    const actualEndLine =
      Number.isFinite(Number(props.endLine)) && Number(props.endLine) >= baseLine
        ? Math.floor(Number(props.endLine))
        : baseLine + Math.max(0, lines.length - 1)
    const commit = String(props.commit || '').trim()
    const fromCommit = String(props.fromCommit || '').trim()
    const toCommit = String(props.toCommit || '').trim()
    const verifiedSource = Boolean(props.verifiedSource)
    const onOpenDiff = typeof props.onOpenDiff === 'function' ? props.onOpenDiff : null
    const highlightKey = Array.isArray(props.highlightLines) ? props.highlightLines.join(',') : ''
    const highlightSet = new Set(
      (Array.isArray(props.highlightLines) ? props.highlightLines : [])
        .map((n) => Math.round(Number(n)))
        .filter((n) => Number.isFinite(n) && n >= 1),
    )
    const hasHighlightLines = highlightSet.size > 0
    const useLineMode = hasHighlightLines || startLine >= 1

    const [highlightedHtml, setHighlightedHtml] = React.useState('')
    const [highlightedLines, setHighlightedLines] = React.useState(null)
    const [copied, setCopied] = React.useState(false)

    React.useEffect(() => {
      let alive = true
      if (!highlighter || !snippet || !lang) {
        setHighlightedHtml('')
        setHighlightedLines(null)
        return () => {
          alive = false
        }
      }
      const theme = paperLight ? 'github-light' : 'github-dark'
      if (useLineMode && typeof highlighter.highlightLines === 'function') {
        setHighlightedHtml('')
        Promise.resolve(highlighter.highlightLines(snippet, lang, theme))
          .then((tokenLines) => {
            if (alive) setHighlightedLines(Array.isArray(tokenLines) ? tokenLines : null)
          })
          .catch(() => {
            if (alive) setHighlightedLines(null)
          })
      } else if (typeof highlighter.highlightCode === 'function') {
        setHighlightedLines(null)
        Promise.resolve(highlighter.highlightCode(snippet, lang, theme))
          .then((html) => {
            if (alive) setHighlightedHtml(typeof html === 'string' ? html : '')
          })
          .catch(() => {
            if (alive) setHighlightedHtml('')
          })
      }
      return () => {
        alive = false
      }
    }, [snippet, lang, paperLight, highlightKey, startLine])

    return h(
      'figure',
      {
        className: 'gazette-code-block',
        'data-gazette-block': 'code',
        'data-gazette-lang': lang || 'text',
        'data-gazette-code-verified': verifiedSource ? '1' : undefined,
      },
      h(
        'div',
        { className: 'gazette-code-head' },
        relPath
          ? h(
              'button',
              {
                type: 'button',
                className: 'gazette-code-file',
                title: relPath,
                onClick: () => {
                  const previewFn = typeof props.onPreviewFile === 'function' ? props.onPreviewFile : onPreviewFile
                  if (previewFn) previewFn(rootPath, relPath)
                },
              },
              `${defaultBaseName(relPath)}${startLine >= 1 ? ` : L${baseLine}–${actualEndLine}` : ''}`,
            )
          : h('span', { className: 'gazette-code-lang' }, lang ? lang.toUpperCase() : 'CODE'),
        h(
          'div',
          { className: 'gazette-code-actions' },
          verifiedSource
            ? h(
                'span',
                {
                  className: 'gazette-code-verified-pill',
                  'data-gazette-verified-badge': '1',
                  title: '宿主已从真实源码逐行校验回填原文',
                },
                '✓ 原文校验',
              )
            : null,
          lang && relPath ? h('span', { className: 'gazette-code-lang-pill' }, lang.toUpperCase()) : null,
          hasHighlightLines
            ? h('span', { className: 'gazette-code-hl-pill' }, `重点 L${Array.from(highlightSet).join(',')}`)
            : null,
          relPath && onOpenDiff
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'gazette-code-diff-btn',
                  'data-gazette-code-diff': relPath,
                  title: `在预览面板查看 ${relPath}${startLine >= 1 ? ` L${baseLine}–${actualEndLine}` : ''} 局部 Diff`,
                  onClick: (event) => {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    onOpenDiff({
                      relPath,
                      commit,
                      fromCommit,
                      toCommit,
                      startLine: startLine >= 1 ? baseLine : 0,
                      endLine: startLine >= 1 ? actualEndLine : 0,
                      label: caption || defaultBaseName(relPath),
                    })
                  },
                },
                '查看 Diff',
              )
            : null,
          copyText
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'gazette-code-copy',
                  onClick: () => {
                    Promise.resolve(copyText(snippet))
                      .then(() => setCopied(true))
                      .catch(() => {})
                  },
                },
                copied ? '✓ 已复制' : '复制',
              )
            : null,
        ),
      ),
      highlightedHtml && !useLineMode
        ? h('div', {
            className: 'gazette-code-shiki',
            dangerouslySetInnerHTML: { __html: highlightedHtml },
          })
        : h(
            'pre',
            { className: 'gazette-code-pre' },
            lines.map((lineText, idx) => {
              const lineNo = baseLine + idx
              const isHl = highlightSet.has(lineNo)
              const shikiLineHtml =
                Array.isArray(highlightedLines) && typeof highlightedLines[idx] === 'string'
                  ? highlightedLines[idx]
                  : null
              return h(
                'div',
                {
                  key: `ln-${lineNo}`,
                  className: isHl ? 'gazette-code-line is-highlighted' : 'gazette-code-line',
                },
                h('span', { className: 'gazette-code-ln', 'data-gazette-ln': String(lineNo) }, String(lineNo)),
                shikiLineHtml !== null
                  ? h('span', {
                      className: 'gazette-code-text',
                      dangerouslySetInnerHTML: { __html: shikiLineHtml || ' ' },
                    })
                  : h('span', { className: 'gazette-code-text' }, lineText || ' '),
              )
            }),
          ),
      caption ? h('figcaption', { className: 'gazette-figure-caption' }, caption) : null,
    )
  }
}

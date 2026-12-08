/**
 * Plugin-wide shared KaTeX MathML rendering capability (Layer 0, alongside
 * `src/markdown/highlight.js` and `src/markdown/render.js`).
 *
 * Uses `output: 'mathml'` so Chromium/Electron renders math natively with zero
 * `.woff2` font asset emission and automatic `currentColor` dark/light inheritance.
 * Zero module-level mutable state.
 */
import { getActiveMathEngine, getSyncKatex } from './katex-runtime.js'

const KATEX_BASE_OPTIONS = Object.freeze({
  output: 'mathml',
  throwOnError: false,
  strict: 'ignore',
  trust: false,
})

/**
 * Factory-scoped async KaTeX loader & hydration notifier for browser builds.
 * Zero module-level mutable state.
 */
export function createMathEngine(options = {}) {
  const chunkLoader = options && options.chunkLoader ? options.chunkLoader : null
  const listeners = new Set()
  let loadedKatex = null
  let loadingPromise = null
  let disposed = false

  function extractKatex(mod) {
    if (!mod || typeof mod !== 'object') return null
    if (mod.katex && typeof mod.katex.renderToString === 'function') return mod.katex
    if (typeof mod.renderToString === 'function') return mod
    return null
  }

  function getKatex() {
    if (loadedKatex) return loadedKatex
    if (chunkLoader && typeof chunkLoader.getLoaded === 'function') {
      const cached = extractKatex(chunkLoader.getLoaded('katex'))
      if (cached) {
        loadedKatex = cached
        return loadedKatex
      }
    }
    return null
  }

  function notify() {
    for (const listener of Array.from(listeners)) {
      try {
        listener()
      } catch {
        /* Subscriber errors must not break hydration. */
      }
    }
  }

  const unsubInvalidation =
    chunkLoader && typeof chunkLoader.subscribeInvalidation === 'function'
      ? chunkLoader.subscribeInvalidation((name) => {
          if (name === 'katex' && !disposed) {
            loadedKatex = null
            loadingPromise = null
            notify()
          }
        })
      : () => {}

  function ensureLoaded() {
    if (disposed) return Promise.resolve(null)
    const ready = getKatex()
    if (ready) return Promise.resolve(ready)
    if (loadingPromise) return loadingPromise
    if (!chunkLoader || typeof chunkLoader.loadChunk !== 'function') {
      return Promise.resolve(null)
    }
    let loadPromise = null
    try {
      loadPromise = Promise.resolve(chunkLoader.loadChunk('katex'))
    } catch {
      return Promise.resolve(null)
    }
    loadingPromise = loadPromise
      .then((mod) => {
        loadingPromise = null
        if (disposed) return null
        const engine = extractKatex(mod)
        if (engine) {
          loadedKatex = engine
          notify()
        }
        return loadedKatex
      })
      .catch(() => {
        loadingPromise = null
        return null
      })
    return loadingPromise
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function dispose() {
    disposed = true
    unsubInvalidation()
    loadedKatex = null
    loadingPromise = null
    listeners.clear()
  }

  return { getKatex, ensureLoaded, subscribe, dispose }
}

const SENTINEL_PREFIX = '\uE000FMMATH'
const SENTINEL_SUFFIX = '\uE001'
const SENTINEL_RE = /\uE000FMMATH([DI])(\d+)\uE001/g
const SOLE_DISPLAY_SENTINEL_RE = /^\s*\uE000FMMATHD(\d+)\uE001\s*$/

function escapeHtmlFallback(text) {
  return String(text == null ? '' : text).replace(/[&<>"]/g, (ch) =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&quot;',
  )
}

/**
 * Render LaTeX expression to native MathML string via KaTeX.
 * Never throws; in browser builds before the `katex` chunk finishes loading,
 * renders a clean `.fm-math-pending` fallback and triggers async hydration.
 */
export function renderMathToMathML(tex, options = {}) {
  const source = String(tex == null ? '' : tex).trim()
  if (!source) return ''
  const displayMode = Boolean(options && options.displayMode)
  const mathEngine = (options && options.mathEngine) || getActiveMathEngine()
  const syncEngine = options && options.disableSyncFallback ? null : getSyncKatex()
  const engine =
    (options && options.katex && typeof options.katex.renderToString === 'function' ? options.katex : null) ||
    (mathEngine && typeof mathEngine.getKatex === 'function' ? mathEngine.getKatex() : null) ||
    syncEngine
  if (!engine || typeof engine.renderToString !== 'function') {
    if (mathEngine && typeof mathEngine.ensureLoaded === 'function') {
      mathEngine.ensureLoaded()
    }
    return `<span class="fm-math-pending">${escapeHtmlFallback(source)}</span>`
  }
  try {
    return engine.renderToString(source, Object.assign({}, KATEX_BASE_OPTIONS, { displayMode }))
  } catch {
    return `<span class="fm-math-error">${escapeHtmlFallback(source)}</span>`
  }
}

/**
 * Render a LaTeX expression directly into a Preact/React element via `h`.
 */
export function renderMathNode(h, tex, options = {}) {
  const displayMode = Boolean(options && options.displayMode)
  const html = renderMathToMathML(tex, options)
  const baseClass = displayMode ? 'fm-math-block' : 'fm-math-inline'
  const className = options && options.className ? `${baseClass} ${options.className}` : baseClass
  return h(displayMode ? 'div' : 'span', {
    key: options && options.key !== undefined ? options.key : undefined,
    className,
    'data-fm-math': displayMode ? 'display' : 'inline',
    dangerouslySetInnerHTML: { __html: html },
  })
}

/**
 * Return inner TeX if a standalone paragraph is exclusively a `$$...$$` display math block.
 */
export function extractDisplayMathBlock(text) {
  const trimmed = String(text == null ? '' : text).trim()
  if (trimmed.length < 5 || !trimmed.startsWith('$$') || !trimmed.endsWith('$$')) return ''
  const inner = trimmed.slice(2, -2).trim()
  if (!inner || inner.includes('$$')) return ''
  return inner
}

function isEscapedAt(str, index) {
  let slashes = 0
  for (let i = index - 1; i >= 0 && str[i] === '\\'; i -= 1) slashes += 1
  return slashes % 2 === 1
}

/**
 * Split plain prose into `{ type: 'text', value }` and `{ type: 'math', value, display }` segments.
 * Preserves currency expressions (`$100 to $200`, `Cost is $100 for $n=1$`), escaped `\$`,
 * double-backslash before math (`\\$x$`), and single unmatched `$`.
 */
export function splitTextWithMath(text) {
  const source = String(text == null ? '' : text)
  if (!source || !source.includes('$')) {
    return source ? [{ type: 'text', value: source }] : []
  }
  const out = []
  let textBuf = ''
  let i = 0
  const len = source.length

  const flushText = () => {
    if (textBuf) {
      out.push({ type: 'text', value: textBuf })
      textBuf = ''
    }
  }

  while (i < len) {
    // Handle runs of backslashes directly preceding `$`
    if (source[i] === '\\') {
      let runEnd = i
      while (runEnd < len && source[runEnd] === '\\') runEnd += 1
      if (runEnd < len && source[runEnd] === '$') {
        const count = runEnd - i
        textBuf += '\\'.repeat(Math.floor(count / 2))
        if (count % 2 === 1) {
          textBuf += '$'
          i = runEnd + 1
          continue
        }
        // Even number of backslashes before `$`: leave `$` to be parsed as math delimiter
        i = runEnd
        continue
      }
      textBuf += source.slice(i, runEnd)
      i = runEnd
      continue
    }

    if (source[i] === '$') {
      // Display math: $$...$$
      if (i + 1 < len && source[i + 1] === '$') {
        let close = -1
        for (let j = i + 2; j < len - 1; j += 1) {
          if (source[j] === '$' && source[j + 1] === '$' && !isEscapedAt(source, j)) {
            close = j
            break
          }
        }
        if (close > i + 2) {
          const inner = source.slice(i + 2, close).trim()
          if (inner) {
            flushText()
            out.push({ type: 'math', value: inner, display: true })
            i = close + 2
            continue
          }
        }
        textBuf += '$$'
        i += 2
        continue
      }

      // Inline math: $...$ (Pandoc/KaTeX currency-safe bounds; abort on invalid interior unescaped `$`)
      const nextCh = i + 1 < len ? source[i + 1] : ''
      if (nextCh && !/\s/.test(nextCh) && nextCh !== '$') {
        let close = -1
        for (let j = i + 1; j < len; j += 1) {
          const ch = source[j]
          if (ch === '\n' || ch === '\r') break
          if (ch === '$' && !isEscapedAt(source, j)) {
            const prevCh = source[j - 1]
            const afterCh = j + 1 < len ? source[j + 1] : ''
            if (/\s/.test(prevCh) || /[0-9]/.test(afterCh)) {
              // Invalid closing `$` (e.g. `$100 for $n=1$`): abort this candidate so `$100` stays text
              break
            }
            close = j
            break
          }
        }
        if (close > i + 1) {
          const inner = source.slice(i + 1, close)
          if (inner.trim()) {
            flushText()
            out.push({ type: 'math', value: inner, display: false })
            i = close + 1
            continue
          }
        }
      }
    }

    textBuf += source[i]
    i += 1
  }

  flushText()
  return out
}

/**
 * Protect raw LaTeX (`$$...$$` and `$...$`) outside Markdown fenced/inline code spans
 * before CommonMark parsing so backslashes (`\\`, `\{`) and `*`/`_` inside math are never mangled.
 */
export function protectMarkdownMath(source) {
  const input = String(source == null ? '' : source)
  if (!input || !input.includes('$')) {
    return { text: input, stash: [] }
  }
  const stash = []
  let out = ''
  let i = 0
  const len = input.length
  let atLineStart = true
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  while (i < len) {
    // Check fenced code block open/close at line start
    if (atLineStart) {
      let ws = i
      while (ws < len && ws - i < 3 && input[ws] === ' ') ws += 1
      const ch = input[ws]
      if (ch === '`' || ch === '~') {
        let run = ws
        while (run < len && input[run] === ch) run += 1
        const runLen = run - ws
        if (!inFence && runLen >= 3) {
          const lineEnd = input.indexOf('\n', run)
          const endPos = lineEnd < 0 ? len : lineEnd + 1
          const info = input.slice(run, lineEnd < 0 ? len : lineEnd)
          if (ch === '~' || !info.includes('`')) {
            inFence = true
            fenceChar = ch
            fenceLen = runLen
            out += input.slice(i, endPos)
            i = endPos
            atLineStart = true
            continue
          }
        } else if (inFence && ch === fenceChar && runLen >= fenceLen) {
          const lineEnd = input.indexOf('\n', run)
          const endPos = lineEnd < 0 ? len : lineEnd + 1
          const trailing = input.slice(run, lineEnd < 0 ? len : lineEnd).trim()
          if (!trailing) {
            inFence = false
            fenceChar = ''
            fenceLen = 0
            out += input.slice(i, endPos)
            i = endPos
            atLineStart = true
            continue
          }
        }
      }
    }

    if (inFence) {
      const nl = input.indexOf('\n', i)
      const endPos = nl < 0 ? len : nl + 1
      out += input.slice(i, endPos)
      i = endPos
      atLineStart = true
      continue
    }

    // Inline code span: skip untouched
    if (input[i] === '`') {
      let ticks = 0
      while (i + ticks < len && input[i + ticks] === '`') ticks += 1
      const opener = '`'.repeat(ticks)
      const closeIdx = input.indexOf(opener, i + ticks)
      if (closeIdx >= 0) {
        const slice = input.slice(i, closeIdx + ticks)
        out += slice
        i = closeIdx + ticks
        atLineStart = slice.endsWith('\n')
        continue
      }
      out += opener
      i += ticks
      atLineStart = false
      continue
    }

    // Display math $$...$$
    if (input[i] === '$' && i + 1 < len && input[i + 1] === '$' && !isEscapedAt(input, i)) {
      let close = -1
      for (let j = i + 2; j < len - 1; j += 1) {
        if (input[j] === '$' && input[j + 1] === '$' && !isEscapedAt(input, j)) {
          close = j
          break
        }
      }
      if (close > i + 2) {
        const inner = input.slice(i + 2, close).trim()
        if (inner) {
          const idx = stash.length
          stash.push({ value: inner, display: true })
          out += `${SENTINEL_PREFIX}D${idx}${SENTINEL_SUFFIX}`
          i = close + 2
          atLineStart = false
          continue
        }
      }
    }

    // Inline math $...$
    if (input[i] === '$' && !isEscapedAt(input, i)) {
      const nextCh = i + 1 < len ? input[i + 1] : ''
      if (nextCh && !/\s/.test(nextCh) && nextCh !== '$') {
        let close = -1
        for (let j = i + 1; j < len; j += 1) {
          const ch = input[j]
          if (ch === '\n' || ch === '\r' || ch === '`') break
          if (ch === '$' && !isEscapedAt(input, j)) {
            const prevCh = input[j - 1]
            const afterCh = j + 1 < len ? input[j + 1] : ''
            if (/\s/.test(prevCh) || /[0-9]/.test(afterCh)) break
            close = j
            break
          }
        }
        if (close > i + 1) {
          const inner = input.slice(i + 1, close)
          if (inner.trim()) {
            const idx = stash.length
            stash.push({ value: inner, display: false })
            out += `${SENTINEL_PREFIX}I${idx}${SENTINEL_SUFFIX}`
            i = close + 1
            atLineStart = false
            continue
          }
        }
      }
    }

    const cur = input[i]
    out += cur
    atLineStart = cur === '\n'
    i += 1
  }

  return { text: out, stash }
}

/**
 * Restore protected LaTeX sentinels inside an mdast tree into `{ type: 'math' }` and `{ type: 'inlineMath' }` nodes.
 */
export function restoreMathInMdast(tree, stash) {
  if (!tree || !Array.isArray(stash) || stash.length === 0) return tree

  const expandTextNode = (node) => {
    const val = String(node.value || '')
    if (!val.includes(SENTINEL_PREFIX)) return [node]
    const parts = []
    let last = 0
    SENTINEL_RE.lastIndex = 0
    let match = SENTINEL_RE.exec(val)
    while (match !== null) {
      if (match.index > last) {
        parts.push({ type: 'text', value: val.slice(last, match.index) })
      }
      const entry = stash[Number(match[2])]
      if (entry) {
        parts.push({ type: 'inlineMath', value: entry.value, display: Boolean(entry.display) })
      } else {
        parts.push({ type: 'text', value: match[0] })
      }
      last = match.index + match[0].length
      match = SENTINEL_RE.exec(val)
    }
    if (last < val.length) {
      parts.push({ type: 'text', value: val.slice(last) })
    }
    return parts
  }

  const walk = (node) => {
    if (!node || typeof node !== 'object' || !Array.isArray(node.children)) return node
    const nextChildren = []
    for (const child of node.children) {
      if (!child || typeof child !== 'object') continue
      if (child.type === 'paragraph' && Array.isArray(child.children) && child.children.length === 1) {
        const only = child.children[0]
        if (only && only.type === 'text') {
          const m = SOLE_DISPLAY_SENTINEL_RE.exec(String(only.value || ''))
          if (m && stash[Number(m[1])]) {
            nextChildren.push({ type: 'math', value: stash[Number(m[1])].value, display: true })
            continue
          }
        }
      }
      if (child.type === 'text') {
        nextChildren.push(...expandTextNode(child))
        continue
      }
      walk(child)
      nextChildren.push(child)
    }
    node.children = nextChildren
    return node
  }

  return walk(tree)
}

/**
 * Convenience helper for text nodes: returns original string when no math is present,
 * otherwise an array of strings and rendered KaTeX MathML elements.
 */
export function renderTextWithMath(h, text, keyPrefix = 'm') {
  const source = String(text == null ? '' : text)
  if (!source || !source.includes('$')) return source
  const segments = splitTextWithMath(source)
  if (!segments.some((s) => s.type === 'math')) return source
  return segments.map((seg, idx) =>
    seg.type === 'math'
      ? renderMathNode(h, seg.value, { displayMode: Boolean(seg.display), key: `${keyPrefix}.${idx}` })
      : seg.value,
  )
}

// Syntax highlighting with shiki, loaded lazily through `shiki-runtime` (in
// browser builds this pulls the standalone `client-shiki.js` chunk on demand
// or during post-panel idle prefetch; in Node tests it imports shiki directly).
//
// The highlighter is a factory: its lazy promise and last error live in the
// instance, so plugin reloads release them instead of keeping module state.

import { loadShikiRuntime } from './shiki-runtime.js'

const LIGHT_THEME = 'github-light'
const DARK_THEME = 'github-dark'

/** Follow the app's colour scheme so token colours stay readable. */
export function currentTheme() {
  try {
    if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
      const root = document.querySelector('.fm-root[data-fm-appearance]')
      const appearance = root && typeof root.getAttribute === 'function' ? root.getAttribute('data-fm-appearance') : ''
      if (appearance === 'light') return LIGHT_THEME
      if (appearance === 'dark') return DARK_THEME
    }
    return typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
      ? DARK_THEME
      : LIGHT_THEME
  } catch (error) {
    return LIGHT_THEME
  }
}

const LANGS = [
  'javascript',
  'typescript',
  'json',
  'bash',
  'python',
  'markdown',
  'html',
  'css',
  'yaml',
  'diff',
  'powershell',
  'ini',
  'java',
  'c',
  'cpp',
  'csharp',
  'go',
  'rust',
]

const ALIASES = {
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  py: 'python',
  md: 'markdown',
  yml: 'yaml',
  patch: 'diff',
  ps1: 'powershell',
  ps: 'powershell',
  pwsh: 'powershell',
  cfg: 'ini',
  conf: 'ini',
  properties: 'ini',
  cs: 'csharp',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hxx: 'cpp',
  rs: 'rust',
  golang: 'go',
}

/** Map an info-string language to a registered one, or '' when unsupported. */
export function normalizeLanguage(lang) {
  const key = String(lang || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)[0]
  if (!key) return ''
  const name = ALIASES[key] || key
  return LANGS.includes(name) ? name : ''
}

const HIGHLIGHT_CACHE_LIMIT = 200
const HIGHLIGHT_CACHE_MAX_CHARS = 32768
const HIGHLIGHT_FRAME_BUDGET_MS = 6

export function createHighlighter(options = {}) {
  const chunkLoader = options && options.chunkLoader ? options.chunkLoader : null
  const cacheLimit =
    Number.isFinite(Number(options && options.cacheLimit)) && Number(options.cacheLimit) >= 0
      ? Math.floor(Number(options.cacheLimit))
      : HIGHLIGHT_CACHE_LIMIT
  const frameBudgetMs =
    Number.isFinite(Number(options && options.frameBudgetMs)) && Number(options.frameBudgetMs) > 0
      ? Number(options.frameBudgetMs)
      : HIGHLIGHT_FRAME_BUDGET_MS
  let highlighterPromise = null
  let lastError = ''
  const htmlCache = new Map()
  const inflight = new Map()
  const queue = []
  let queueRaf = 0
  let disposed = false

  function clearCaches() {
    htmlCache.clear()
    inflight.clear()
    if (queueRaf && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(queueRaf)
    }
    queueRaf = 0
    while (queue.length > 0) {
      const task = queue.shift()
      if (task && typeof task.resolve === 'function') task.resolve(null)
    }
  }

  function cacheGet(key) {
    if (!key || !htmlCache.has(key)) return null
    const val = htmlCache.get(key)
    htmlCache.delete(key)
    htmlCache.set(key, val)
    return val
  }

  function cacheSet(key, val) {
    if (!key || !val || cacheLimit <= 0) return
    if (htmlCache.has(key)) htmlCache.delete(key)
    htmlCache.set(key, val)
    while (htmlCache.size > cacheLimit) {
      const oldest = htmlCache.keys().next().value
      if (oldest === undefined) break
      htmlCache.delete(oldest)
    }
  }

  function runOneHighlight(highlighter, code, language, theme, cacheKey) {
    let out = null
    try {
      out = highlighter.codeToHtml(code, { lang: language, theme })
    } catch (error) {
      lastError = String((error && error.message) || error)
      out = null
    }
    if (out && cacheKey) cacheSet(cacheKey, out)
    return out
  }

  function drainQueue() {
    queueRaf = 0
    if (disposed || queue.length === 0) return
    const nowFn =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? () => performance.now()
        : () => Date.now()
    const started = nowFn()
    let ran = 0
    while (queue.length > 0) {
      const task = queue.shift()
      if (!task) continue
      const cached = task.cacheKey ? cacheGet(task.cacheKey) : null
      const out =
        cached !== null
          ? cached
          : runOneHighlight(task.highlighter, task.code, task.language, task.theme, task.cacheKey)
      if (task.cacheKey && inflight.get(task.cacheKey) === task.promise) {
        inflight.delete(task.cacheKey)
      }
      task.resolve(out)
      ran += 1
      if (queue.length > 0 && ran >= 1 && nowFn() - started >= frameBudgetMs) {
        break
      }
    }
    if (
      !disposed &&
      queue.length > 0 &&
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      queueRaf = window.requestAnimationFrame(drainQueue)
    }
  }

  const unsubInvalidation =
    chunkLoader && typeof chunkLoader.subscribeInvalidation === 'function'
      ? chunkLoader.subscribeInvalidation((name) => {
          if (name === 'shiki') {
            highlighterPromise = null
            lastError = ''
            clearCaches()
          }
        })
      : () => {}

  /** Last highlighter failure, for diagnostics. */
  function lastHighlightError() {
    return lastError
  }

  /** Lazily load the shiki chunk and create the highlighter; returns null on failure. */
  function getHighlighter() {
    if (!highlighterPromise) {
      highlighterPromise = Promise.resolve()
        .then(() => loadShikiRuntime(chunkLoader))
        .then((runtime) => {
          if (!runtime || typeof runtime.createShikiHighlighter !== 'function') return null
          return runtime.createShikiHighlighter()
        })
        .catch((error) => {
          lastError = String((error && error.message) || error)
          highlighterPromise = null
          return null
        })
    }
    return highlighterPromise
  }

  function resolveTheme(themeOverride) {
    if (themeOverride === LIGHT_THEME || themeOverride === 'light') return LIGHT_THEME
    if (themeOverride === DARK_THEME || themeOverride === 'dark') return DARK_THEME
    return currentTheme()
  }

  /**
   * Highlight code to HTML with bounded LRU caching and browser frame-budgeted
   * scheduling so mounting 15+ code blocks during a chapter jump never stalls a
   * single animation frame. Returns null when unsupported or failed.
   */
  async function highlightCode(code, lang, themeOverride) {
    const language = normalizeLanguage(lang)
    if (!language || !code || disposed) return null
    const text = String(code)
    const theme = resolveTheme(themeOverride)
    const cacheKey = text.length <= HIGHLIGHT_CACHE_MAX_CHARS ? theme + '\u0000' + language + '\u0000' + text : ''
    if (cacheKey) {
      const hit = cacheGet(cacheKey)
      if (hit !== null) return hit
      const existing = inflight.get(cacheKey)
      if (existing) return existing
    }
    const highlighter = await getHighlighter()
    if (!highlighter || disposed) return null
    if (cacheKey) {
      const hitAfterLoad = cacheGet(cacheKey)
      if (hitAfterLoad !== null) return hitAfterLoad
      const existingAfterLoad = inflight.get(cacheKey)
      if (existingAfterLoad) return existingAfterLoad
    }
    const useFrameQueue = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
    if (!useFrameQueue) {
      return runOneHighlight(highlighter, text, language, theme, cacheKey)
    }
    let resolveTask
    const promise = new Promise((resolve) => {
      resolveTask = resolve
    })
    if (cacheKey) inflight.set(cacheKey, promise)
    queue.push({ highlighter, code: text, language, theme, cacheKey, resolve: resolveTask, promise })
    if (!queueRaf) {
      queueRaf = window.requestAnimationFrame(drainQueue)
    }
    return promise
  }

  function dispose() {
    disposed = true
    unsubInvalidation()
    clearCaches()
    highlighterPromise = null
    lastError = ''
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>]/g, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'))
  }

  /**
   * Tokenize only the requested lines into per-line HTML. Used by the virtual
   * code view: a large file can be highlighted while only visible rows exist in
   * the DOM.
   */
  async function highlightLines(code, lang, themeOverride) {
    const language = normalizeLanguage(lang)
    if (!language || !code) return null
    const highlighter = await getHighlighter()
    if (!highlighter) return null
    try {
      const result = await highlighter.codeToTokens(code, { lang: language, theme: resolveTheme(themeOverride) })
      return result.tokens.map((tokens) =>
        tokens
          .map((token) => {
            const style = token.htmlStyle || (token.color ? 'color:' + token.color : '')
            const text = escapeHtml(token.content)
            return style ? '<span style="' + style + '">' + text + '</span>' : text
          })
          .join(''),
      )
    } catch (error) {
      lastError = String((error && error.message) || error)
      return null
    }
  }

  return { highlightCode, highlightLines, lastHighlightError, dispose }
}

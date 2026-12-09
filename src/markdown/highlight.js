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

export function createHighlighter(options = {}) {
  const chunkLoader = options && options.chunkLoader ? options.chunkLoader : null
  let highlighterPromise = null
  let lastError = ''
  const unsubInvalidation =
    chunkLoader && typeof chunkLoader.subscribeInvalidation === 'function'
      ? chunkLoader.subscribeInvalidation((name) => {
          if (name === 'shiki') {
            highlighterPromise = null
            lastError = ''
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
   * Highlight code to HTML. Returns null when the language is unsupported or
   * the highlighter failed, so callers can fall back to plain text.
   */
  async function highlightCode(code, lang, themeOverride) {
    const language = normalizeLanguage(lang)
    if (!language || !code) return null
    const highlighter = await getHighlighter()
    if (!highlighter) return null
    try {
      return highlighter.codeToHtml(code, { lang: language, theme: resolveTheme(themeOverride) })
    } catch (error) {
      lastError = String((error && error.message) || error)
      return null
    }
  }

  function dispose() {
    unsubInvalidation()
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

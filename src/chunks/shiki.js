/**
 * Lazy `shiki` syntax-highlighting engine chunk (`client-shiki.js`).
 * Loaded on-demand or via post-panel idle prefetch — never bundled into `client.js`.
 */
import { createHighlighterCore } from 'shiki/core'
import { createOnigurumaEngine } from '@shikijs/engine-oniguruma'

const LANGUAGE_LOADERS = {
  javascript: () => import('shiki/langs/javascript.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
}

const LANGS = Object.keys(LANGUAGE_LOADERS)

export async function createShikiHighlighter() {
  return createHighlighterCore({
    themes: [import('shiki/themes/github-light.mjs'), import('shiki/themes/github-dark.mjs')],
    langs: LANGS.map((lang) => LANGUAGE_LOADERS[lang]()),
    engine: createOnigurumaEngine(() => import('shiki/wasm')),
  })
}

export default { createShikiHighlighter }

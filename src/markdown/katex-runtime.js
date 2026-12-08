/**
 * Node / synchronous runtime bridge for KaTeX (`build.mjs` aliases this to
 * `./katex-runtime.browser.js` when bundling browser artifacts).
 */
import katex from 'katex'

export function getSyncKatex() {
  return katex
}

export function getActiveMathEngine() {
  return (typeof globalThis !== 'undefined' && globalThis.__fmMathRuntime__) || null
}

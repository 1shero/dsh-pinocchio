/**
 * Browser runtime bridge for KaTeX: zero static `katex` imports so `client.js`
 * and non-engine chunks never inline KaTeX.
 */
export function getSyncKatex() {
  const runtime = typeof globalThis !== 'undefined' ? globalThis.__fmMathRuntime__ : null
  return runtime && typeof runtime.getKatex === 'function' ? runtime.getKatex() : null
}

export function getActiveMathEngine() {
  return (typeof globalThis !== 'undefined' && globalThis.__fmMathRuntime__) || null
}

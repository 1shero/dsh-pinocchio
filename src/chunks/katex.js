/**
 * Lazy `katex` MathML engine chunk (`client-katex.js`).
 * Loaded on-demand or via post-panel idle prefetch — never bundled into `client.js`.
 */
import katex from 'katex'

export { katex }
export function renderToString(source, options) {
  return katex.renderToString(source, options)
}

export default { katex, renderToString }

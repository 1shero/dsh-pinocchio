// Markdown provider port: delegates to an optional engine and always has a
// plain-text fallback when the component is absent or fails.
import assert from 'node:assert/strict'
import { createMarkdownProvider } from '../src/markdown/provider.js'

let checks = 0
function ok(value, message) {
  assert.ok(value, message)
  checks += 1
}
function eq(actual, expected, message) {
  assert.deepEqual(actual, expected, message)
  checks += 1
}
function fakeH(type, props, ...children) {
  return { type, props: props || null, children }
}

const empty = createMarkdownProvider({ h: fakeH })
eq(empty.available, false, 'no engine reports unavailable')
eq(empty.codeAvailable, false, 'no engine has no code component')
eq(empty.renderMarkdown(''), [], 'empty fallback Markdown is empty')
const plain = empty.renderMarkdown('# not parsed')
eq(plain.length, 1, 'fallback Markdown returns one node')
eq(plain[0].type, 'pre', 'fallback Markdown is a pre node')
eq(plain[0].props['data-markdown-fallback'], 'true', 'fallback Markdown is marked')
eq(plain[0].children[0], '# not parsed', 'fallback keeps source text')
const codeFallback = empty.renderCode({ code: 'const x = 1', lang: 'js', className: 'code' })
eq(codeFallback.type, 'pre', 'fallback code is a pre node')
eq(codeFallback.props['data-code-fallback'], 'true', 'fallback code is marked')
eq(codeFallback.children[0].type, 'code', 'fallback code has a code child')
eq(empty.stats().unavailable, true, 'fallback stats mark unavailable')

const calls = { reset: 0, dispose: 0, code: 0 }
const fakeView = {
  renderMarkdown: (text, identity) => [
    { type: 'p', props: null, children: [String(text), identity && identity.messageId] },
  ],
  CodeBlock: function CodeBlock() {
    calls.code += 1
    return null
  },
  markdownCacheStats: () => ({ streams: 2, blocks: 3 }),
  resetMarkdownCache: () => {
    calls.reset += 1
  },
  dispose: () => {
    calls.dispose += 1
  },
}
const provider = createMarkdownProvider({ h: fakeH, view: fakeView, trace: () => {} })
eq(provider.available, true, 'engine reports available')
eq(provider.codeAvailable, true, 'engine reports code component')
const rendered = provider.renderMarkdown('hello', { messageId: 'm1' })
eq(rendered[0].type, 'p', 'delegates Markdown render')
eq(rendered[0].children[1], 'm1', 'passes Markdown identity')
const codeNode = provider.renderCode({ code: 'x', lang: 'js', className: 'code' })
eq(typeof codeNode.type, 'function', 'code delegates to the engine component')
eq(codeNode.props.className, 'code', 'code forwards component props')
eq(provider.stats(), { streams: 2, blocks: 3 }, 'delegates cache stats')
provider.reset()
provider.dispose()
eq(calls.reset, 1, 'delegates cache reset')
eq(calls.dispose, 1, 'delegates dispose')

let threw = false
const throwing = createMarkdownProvider({
  h: fakeH,
  view: {
    renderMarkdown: () => {
      throw new Error('engine down')
    },
  },
})
const recovered = throwing.renderMarkdown('text')
threw = recovered[0].type === 'pre' && recovered[0].props['data-markdown-fallback'] === 'true'
ok(threw, 'Markdown engine failure falls back to plain text')
record('markdown-provider smoke: ' + checks + ' checks passed')

function record(line) {
  console.log('\n' + line)
}

// Renderer smoke test: mdast → h() element tree.
// Run: node test/markdown-render.smoke.mjs

import { parseMarkdown } from '../src/markdown/pipeline.js'
import { headingSlug, renderTree, resolveLocalPath } from '../src/markdown/render.js'
import { extractDisplayMathBlock, renderMathNode, renderMathToMathML, splitTextWithMath } from '../src/markdown/math.js'

let checks = 0
const ok = (label, value) => {
  if (!value) throw new Error('FAILED: ' + label)
  checks += 1
  console.log('  ok  ' + label)
}

// Minimal createElement: same shape React produces for our assertions.
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })
const flat = (nodes) => JSON.stringify(nodes)

const source = [
  '# 标题',
  '',
  '段落 with **粗体**、`code` 和 [链接](https://example.com)。',
  '',
  '| 名称 | 大小 |',
  '| :--- | ---: |',
  '| a.txt | 1 KB |',
  '| b.txt | 2 KB |',
  '',
  '- [ ] 未完成',
  '- [x] 已完成',
  '',
  '> 引用',
  '',
  '```js',
  'const a = 1',
  '```',
].join('\n')

const tree = parseMarkdown(source)
const nodes = renderTree(tree, h, {
  codeBlock: ({ key, lang, code }) => ({ type: 'code-block', props: { key, lang, code }, children: [] }),
})

const classes = nodes.map((node) => node.props.className)
ok('heading rendered', classes.includes('fm-ai-h fm-ai-h1'))
ok('paragraph rendered', classes.includes('fm-ai-p'))
ok('table rendered', classes.includes('fm-ai-table-wrap'))
ok('task list rendered', classes.includes('fm-ai-list'))
ok('blockquote rendered', classes.includes('fm-ai-quote'))
ok(
  'code block delegated to component',
  nodes.some((node) => node.type === 'code-block'),
)

const tableNode = nodes.find((node) => node.props.className === 'fm-ai-table-wrap')
const tableHtml = flat(tableNode)
ok('table has header cells', tableHtml.includes('th'))
ok('table has body cells', tableHtml.includes('b.txt'))
ok('table keeps alignment', tableHtml.includes('"textAlign":"right"'))

const para = nodes.find((node) => node.props.className === 'fm-ai-p')
const paraHtml = flat(para)
ok('bold becomes strong', paraHtml.includes('strong'))
ok('inline code becomes code', paraHtml.includes('fm-ai-inline-code'))
ok('link gets rel', paraHtml.includes('noreferrer'))

const list = nodes.find((node) => node.props.className === 'fm-ai-list')
ok('task list marks checked items', flat(list).includes('☑') && flat(list).includes('☐'))

const codeNode = nodes.find((node) => node.type === 'code-block')
ok('code block keeps language and body', codeNode.props.lang === 'js' && codeNode.props.code.includes('const a = 1'))

// Relative path normalization with .. / . segments (Windows & POSIX)
ok(
  'resolveLocalPath collapses .. segments on Windows',
  resolveLocalPath('D:\\workspace\\docs\\wiki', '../dev/pitfalls.md') === 'D:\\workspace\\docs\\dev\\pitfalls.md',
)
ok(
  'resolveLocalPath collapses ./ segments on POSIX',
  resolveLocalPath('/work/docs/wiki', './modules/ai.md') === '/work/docs/wiki/modules/ai.md',
)
ok('headingSlug normalizes headings', headingSlug('第 2 节: Overview!') === '第-2-节-overview')

// Local file links ALWAYS call preventDefault even when onOpenFile is omitted (no black-screen navigation)
const linkNodes = renderTree(parseMarkdown('读 [指南](../guide.md) 或 [跳到标题](#标题)'), h, {})
const findFirst = (root, pred) => {
  if (!root || typeof root !== 'object') return null
  if (pred(root)) return root
  for (const child of Array.isArray(root.children) ? root.children : []) {
    const found = findFirst(child, pred)
    if (found) return found
  }
  return null
}
const unhandledFileLink = findFirst(
  { children: linkNodes },
  (n) => n.type === 'a' && n.props['data-file-path'] === '../guide.md',
)
let fileDefaultPrevented = false
unhandledFileLink.props.onClick({
  preventDefault() {
    fileDefaultPrevented = true
  },
})
ok('local file link prevents default navigation even without onOpenFile', fileDefaultPrevented === true)

// In-page #anchor links omit target="_blank" and invoke onAnchor with preventDefault
let jumpedAnchor = ''
let anchorDefaultPrevented = false
const anchorNodes = renderTree(parseMarkdown('# 概述\n\n见 [概述](#概述)'), h, {
  onAnchor: (a) => {
    jumpedAnchor = a
  },
})
const headingEl = findFirst({ children: anchorNodes }, (n) => n.props && n.props['data-md-heading'] === '概述')
ok('heading emits data-md-heading slug', Boolean(headingEl))
const anchorEl = findFirst({ children: anchorNodes }, (n) => n.type === 'a' && n.props['data-anchor'] === '概述')
ok('anchor link does not open a blank target tab', Boolean(anchorEl) && anchorEl.props.target === undefined)
anchorEl.props.onClick({
  preventDefault() {
    anchorDefaultPrevented = true
  },
})
ok('clicking anchor link prevents default and invokes onAnchor', anchorDefaultPrevented && jumpedAnchor === '概述')

// Shared plugin-wide KaTeX MathML rendering in Markdown (inline, display, currency-safe, error-safe)
const inlineMl = renderMathToMathML('E = mc^2', { displayMode: false })
ok(
  'renderMathToMathML emits native MathML <math> without .woff2 HTML spans',
  inlineMl.includes('<math') && !inlineMl.includes('katex-html'),
)
const malformedMl = renderMathToMathML('\\invalidcommand{', { displayMode: false })
ok('renderMathToMathML never throws on malformed TeX', typeof malformedMl === 'string' && malformedMl.length > 0)
ok(
  'extractDisplayMathBlock recognizes standalone $$...$$',
  extractDisplayMathBlock('$$\n\\frac{a}{b}\n$$') === '\\frac{a}{b}',
)
ok(
  'splitTextWithMath leaves currency amounts untouched',
  splitTextWithMath('Budget is $100 to $200 today.').every((s) => s.type === 'text'),
)

const mdMathTree = parseMarkdown(
  '公式 $E = mc^2$ 与价格 $100 to $200 和代码 `$HOME`。\n\n$$\nT(n) = T_s + \\frac{T_p}{n}\n$$',
)
const mdMathNodes = renderTree(mdMathTree, h, {})
const mdMathFlat = flat(mdMathNodes)
ok(
  'Markdown renders inline $E = mc^2$ via shared KaTeX MathML',
  mdMathFlat.includes('fm-math-inline') && mdMathFlat.includes('<math'),
)
ok('Markdown renders display $$...$$ block via shared KaTeX MathML', mdMathFlat.includes('fm-math-block'))
ok('Markdown preserves literal currency $100 to $200 untouched', mdMathFlat.includes('$100 to $200'))
ok('Markdown preserves inline code `$HOME` untouched', mdMathFlat.includes('"$HOME"'))
ok(
  'renderMathNode produces a valid element',
  renderMathNode(h, 'x^2', { displayMode: false }).props['data-fm-math'] === 'inline',
)

// Review Finding #5 regressions: matrix \\ preservation, \{ braces, asterisked inline math, mixed currency+math, \\$x$
const matrixMd = '$$\n\\begin{pmatrix}\na & b \\\\\nc & d\n\\end{pmatrix}\n$$'
const matrixNodes = renderTree(parseMarkdown(matrixMd), h, {})
const matrixFlat = flat(matrixNodes)
ok('display matrix preserves \\\\ row break (produces 2 <mtr> rows)', (matrixFlat.match(/<mtr>/g) || []).length === 2)

const setBraceMd = '集合 $\\{x \\in \\mathbb{R} \\mid x > 0\\}$ 与 $x^{*} + y^{*}$。'
const setBraceFlat = flat(renderTree(parseMarkdown(setBraceMd), h, {}))
ok(
  'inline math preserves \\{ braces and * superscripts without CommonMark emphasis splitting',
  setBraceFlat.includes('fm-math-inline') && !setBraceFlat.includes('"type":"em"'),
)

const mixedCurrSegs = splitTextWithMath('Cost is $100 for $n=1$ items')
ok(
  'mixed currency + math preserves $100 as text and parses $n=1$ cleanly',
  mixedCurrSegs.length === 3 &&
    mixedCurrSegs[0].type === 'text' &&
    mixedCurrSegs[0].value.includes('$100') &&
    mixedCurrSegs[1].type === 'math' &&
    mixedCurrSegs[1].value === 'n=1',
)

const escapedSlashMath = splitTextWithMath('Foo \\\\$x$ bar')
ok(
  'double backslash before $ emits literal backslash plus math $x$',
  escapedSlashMath.some((s) => s.type === 'math' && s.value === 'x'),
)

console.log('\nmarkdown render smoke: ' + checks + ' checks passed')

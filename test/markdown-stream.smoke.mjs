// Streaming Markdown smoke test: tail repair + completed-block cache.
// Run: node test/markdown-stream.smoke.mjs

import { parseMarkdown, parseMarkdownStreaming, createStreamingMarkdownParser } from '../src/markdown/pipeline.js'
import { renderTree } from '../src/markdown/render.js'
import {
  repairStreamingMarkdown,
  splitMarkdownBlocks,
  createMarkdownBlockCache,
} from '../src/markdown/stream-repair.js'

let checks = 0
const ok = (label, value) => {
  if (!value) throw new Error('FAILED: ' + label)
  checks += 1
  console.log('  ok  ' + label)
}

const types = (tree) => (tree.children || []).map((node) => node.type)
const walk = (node, visit) => {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const child of node.children || []) walk(child, visit)
}
const find = (tree, type) => {
  let found = null
  walk(tree, (node) => {
    if (!found && node.type === type) found = node
  })
  return found
}
const countOf = (text, needle) => text.split(needle).length - 1
// Structural comparison that ignores mdast `position` offsets, which are
// relative to the parsed block rather than to the whole streamed document.
const shape = (node) => {
  if (!node || typeof node !== 'object') return node
  const out = { type: node.type }
  for (const key of ['depth', 'value', 'lang', 'ordered', 'checked', 'align', 'url']) {
    if (node[key] !== undefined) out[key] = node[key]
  }
  if (node.children) out.children = node.children.map(shape)
  return out
}

// ---------------------------------------------------------------------------
// Empty / plain / already-closed input
// ---------------------------------------------------------------------------
const empty = repairStreamingMarkdown('')
ok('empty text unchanged', empty.text === '')
ok('empty has no open construct', !empty.openFence && !empty.openInline && !empty.openTable && !empty.changed)

const blank = repairStreamingMarkdown('   \n\t\n')
ok('whitespace-only text unchanged', blank.text === '   \n\t\n' && !blank.changed)

const plain = repairStreamingMarkdown('just some plain text')
ok('plain text unchanged', plain.text === 'just some plain text' && !plain.changed)

const closedStrong = repairStreamingMarkdown('Hello **world**')
ok('closed strong unchanged', closedStrong.text === 'Hello **world**' && !closedStrong.openStrong)

const escaped = repairStreamingMarkdown('literal \\*\\* markers')
ok('escaped markers not repaired', escaped.text === 'literal \\*\\* markers' && !escaped.openStrong)

const inlineCode = repairStreamingMarkdown('use `a ** b` here')
ok('strong markers inside inline code are ignored', inlineCode.text === 'use `a ** b` here' && !inlineCode.openStrong)

const trailingStrong = repairStreamingMarkdown('literal word**')
ok(
  'trailing strong marker is not treated as an opener',
  trailingStrong.text === 'literal word**' && !trailingStrong.openStrong,
)

const spacedStrong = repairStreamingMarkdown('a ** b')
ok('whitespace-flanked strong marker is not repaired', spacedStrong.text === 'a ** b' && !spacedStrong.openStrong)

// ---------------------------------------------------------------------------
// Unterminated strong
// ---------------------------------------------------------------------------
const strong = repairStreamingMarkdown('Hello **wor')
ok('open strong is closed', strong.text === 'Hello **wor**')
ok('open strong is reported', strong.openStrong && strong.openInline && strong.changed)
ok('open strong repair is labelled', strong.repairs.includes('strong'))
const strongTree = parseMarkdownStreaming('Hello **wor').tree
ok('repaired strong parses as strong', Boolean(find(strongTree, 'strong')))

// ---------------------------------------------------------------------------
// Unterminated code fences
// ---------------------------------------------------------------------------
const fence = repairStreamingMarkdown('```js\nconst a = 1')
ok('open backtick fence is closed', fence.text === '```js\nconst a = 1\n```')
ok('open fence is reported', fence.openFence && !fence.openInline && fence.changed)
ok('open fence repair is labelled', fence.repairs.includes('fence'))
const fenceTree = parseMarkdownStreaming('```js\nconst a = 1').tree
const fenceCode = find(fenceTree, 'code')
ok(
  'closed fence parses as a code block',
  Boolean(fenceCode) && fenceCode.lang === 'js' && fenceCode.value === 'const a = 1',
)

const tilde = repairStreamingMarkdown('~~~py\nx\n')
ok('open tilde fence is closed', tilde.text === '~~~py\nx\n~~~' && tilde.openFence)

const boldInsideFence = repairStreamingMarkdown('```\n** still code\n')
ok(
  'strong inside an open fence is not repaired',
  countOf(boldInsideFence.text, '**') === 1 && boldInsideFence.openFence,
)

const closedFence = repairStreamingMarkdown('```js\nconst a = 1\n```')
ok('closed fence unchanged', closedFence.text === '```js\nconst a = 1\n```' && !closedFence.openFence)

// ---------------------------------------------------------------------------
// Unterminated links / images
// ---------------------------------------------------------------------------
const link = repairStreamingMarkdown('See [docs](https://exa')
ok('open link destination is closed', link.text === 'See [docs](https://exa)')
ok('open link is reported', link.openLink && link.openInline && link.changed)
const linkTree = parseMarkdownStreaming('See [docs](https://exa').tree
const linkNode = find(linkTree, 'link')
ok('repaired link parses as a link', Boolean(linkNode) && linkNode.url === 'https://exa')

const label = repairStreamingMarkdown('See [docs')
ok('open link label is closed', label.text === 'See [docs]' && label.openLink)

const closedLink = repairStreamingMarkdown('See [docs](https://example.com)')
ok('closed link unchanged', closedLink.text === 'See [docs](https://example.com)' && !closedLink.openLink)

const image = repairStreamingMarkdown('![alt](img/shot')
ok('open image destination is closed', image.text === '![alt](img/shot)' && image.openLink)

const strongLink = repairStreamingMarkdown('**[docs](https://exa')
ok(
  'strong and link repairs compose',
  strongLink.text === '**[docs](https://exa)**' && strongLink.openStrong && strongLink.openLink,
)

// ---------------------------------------------------------------------------
// Unterminated tables
// ---------------------------------------------------------------------------
const table = repairStreamingMarkdown('| a | b |')
ok('header without delimiter gets one', table.text === '| a | b |\n| --- | --- |')
ok('table repair is reported', table.openTable && table.changed && table.repairs.includes('table'))
const tableTree = parseMarkdownStreaming('| 名称 | 大小 |').tree
const tableNode = find(tableTree, 'table')
ok('repaired table parses as a table', Boolean(tableNode) && tableNode.children.length === 1)

const partial = repairStreamingMarkdown('| 名称 | 大小 |\n| :--- |')
ok('half-typed delimiter is completed', partial.text === '| 名称 | 大小 |\n| :--- | --- |')
ok(
  'partial table repair keeps alignment hint',
  find(parseMarkdownStreaming('| 名称 | 大小 |\n| :--- |').tree, 'table').align[0] === 'left',
)

const completeTable = ['| a | b |', '| --- | --- |', '| 1 | 2 |'].join('\n')
const settledTable = repairStreamingMarkdown(completeTable)
ok('complete table unchanged', settledTable.text === completeTable && !settledTable.openTable)

const tableRow = repairStreamingMarkdown('| a | b |\n| --- | --- |\n| 1 | 2')
ok(
  'table body row of an active table is not a new table',
  tableRow.text === '| a | b |\n| --- | --- |\n| 1 | 2' && !tableRow.openTable,
)

const prosePipe = repairStreamingMarkdown('see | for details')
ok('single prose pipe is not treated as a table', prosePipe.text === 'see | for details' && !prosePipe.openTable)

const prosePipes = repairStreamingMarkdown('a | b | c')
ok('prose pipes without a leading pipe are not a table', prosePipes.text === 'a | b | c' && !prosePipes.openTable)

// ---------------------------------------------------------------------------
// Completed prefix is untouched
// ---------------------------------------------------------------------------
const streamingText = [
  '# Title',
  '',
  'Paragraph **done** and [link](https://example.com)',
  '',
  '| a | b |',
  '| --- | --- |',
  '| 1 | 2 |',
  '',
  'open **tail',
].join('\n')
const tail = repairStreamingMarkdown(streamingText)
ok('completed prefix is byte-identical', tail.text === streamingText + '**')
ok('only the final block is repaired', tail.repairs.length === 1 && tail.repairs[0] === 'strong' && !tail.openTable)

const earlier = repairStreamingMarkdown('**unclosed in a completed block\n\nafter')
ok(
  'unclosed marker in a completed block is left alone',
  earlier.text === '**unclosed in a completed block\n\nafter' && !earlier.changed,
)

const settled = repairStreamingMarkdown('open **tail\n\n')
ok('block terminated by a blank line needs no repair', settled.text === 'open **tail\n\n' && !settled.changed)

// ---------------------------------------------------------------------------
// Idempotency matrix
// ---------------------------------------------------------------------------
const samples = [
  '',
  'plain text',
  'Hello **wor',
  'Hello **world**',
  '```js\nconst a = 1',
  '```js\nconst a = 1\n```',
  '~~~\nx\n',
  'See [docs](https://exa',
  'See [docs](https://exa)',
  'See [docs',
  '| a | b |',
  '| a | b |\n| --- |',
  '| a | b |\n| --- | --- |\n| 1 | 2 |',
  '# t\n\n**a',
  '**done**\n\nafter',
]
for (const sample of samples) {
  const first = repairStreamingMarkdown(sample)
  const second = repairStreamingMarkdown(first.text)
  const label = 'idempotent: ' + JSON.stringify(sample).slice(0, 28)
  ok(label, second.text === first.text && !second.changed)
}

// ---------------------------------------------------------------------------
// Block splitting
// ---------------------------------------------------------------------------
const twoBlocks = splitMarkdownBlocks('one\n\ntwo')
ok('blank line splits blocks', twoBlocks.length === 2 && twoBlocks[0].complete && !twoBlocks[1].complete)
ok('block text is the raw slice', twoBlocks[0].text === 'one' && twoBlocks[1].text === 'two')

const newlineOnly = splitMarkdownBlocks('one\n')
ok(
  'single trailing newline is not a block boundary',
  newlineOnly.length === 1 && !newlineOnly[0].complete && newlineOnly[0].text === 'one',
)

const blankEnd = splitMarkdownBlocks('one\n\n')
ok('blank line closes a block', blankEnd.length === 1 && blankEnd[0].complete && blankEnd[0].text === 'one')

const fencedBlank = splitMarkdownBlocks('```\na\n\nb\n```')
ok('blank lines inside a fence do not split', fencedBlank.length === 1 && fencedBlank[0].text === '```\na\n\nb\n```')

const looseList = splitMarkdownBlocks('- a\n\n- b')
ok('blank line inside a loose list does not split', looseList.length === 1 && looseList[0].text === '- a\n\n- b')

const settledList = splitMarkdownBlocks('- a\n\n- b\n\n')
ok(
  'loose list block keeps its blank line',
  settledList.length === 1 && settledList[0].complete && settledList[0].text === '- a\n\n- b',
)

const tableSplit = splitMarkdownBlocks('| a | b |\n| --- | --- |\n\nnext')
ok(
  'table followed by a blank line is completed',
  tableSplit.length === 2 && tableSplit[0].complete && tableSplit[0].text === '| a | b |\n| --- | --- |',
)

// ---------------------------------------------------------------------------
// Completed-block cache
// ---------------------------------------------------------------------------
const parsedOnce = []
const cache = createMarkdownBlockCache((text) => {
  parsedOnce.push(text)
  return { type: 'root', children: [{ type: 'paragraph', value: text }] }
})
const firstParse = cache.parse('one\n\ntwo')
ok('first cache pass parses all blocks', parsedOnce.join('|') === 'one|two')
ok(
  'first cache pass has no reuse',
  firstParse.stats.blocks === 2 &&
    firstParse.stats.completedBlocks === 1 &&
    firstParse.stats.parsedBlocks === 2 &&
    firstParse.stats.reusedBlocks === 0,
)

parsedOnce.length = 0
const secondParse = cache.parse('one\n\ntwo\n\nthree')
ok('completed blocks are not re-parsed', parsedOnce.join('|') === 'three')
ok(
  'cache reports reused and parsed counts',
  secondParse.stats.reusedBlocks === 2 && secondParse.stats.parsedBlocks === 1,
)
ok('reused block keeps its subtree identity', secondParse.tree.children[0] === firstParse.tree.children[0])

parsedOnce.length = 0
const thirdParse = cache.parse('one\n\ntwo\n\nthree\n\n')
ok('freshly completed block is reused too', parsedOnce.length === 0 && thirdParse.stats.reusedBlocks === 3)
ok('combined tree keeps every block', thirdParse.tree.children.length === 3)

parsedOnce.length = 0
const fourthParse = cache.parse('one\n\ntwo\n\nthree\n\nfour')
ok('only the new tail block is parsed', parsedOnce.join('|') === 'four' && fourthParse.stats.reusedBlocks === 3)

parsedOnce.length = 0
cache.reset()
cache.parse('one\n\ntwo')
ok('reset clears cached blocks', parsedOnce.join('|') === 'one|two')

// ---------------------------------------------------------------------------
// Pipeline wrapper + real micromark parser
// ---------------------------------------------------------------------------
const parser = createStreamingMarkdownParser()
const step1 = parser.parse('# Title\n\nfirst **para')
ok(
  'streaming parser repairs the tail',
  step1.text === '# Title\n\nfirst **para**' && step1.openStrong && step1.repaired,
)
ok('streaming parser returns a root', step1.tree.type === 'root')
ok(
  'streaming parser keeps block types',
  types(step1.tree).includes('heading') && types(step1.tree).includes('paragraph'),
)
const headingNode = find(step1.tree, 'heading')

const step2 = parser.parse('# Title\n\nfirst **para**\n\nsecond')
ok('completed heading subtree is reused', find(step2.tree, 'heading') === headingNode)
ok('streaming cache parses only the open tail', step2.stats.reusedBlocks === 2 && step2.stats.parsedBlocks === 1)

const step3 = parser.parse('# Title\n\nfirst **para**\n\nsecond\n\n')
ok(
  'closing the tail does not re-parse completed blocks',
  step3.stats.reusedBlocks === 3 && step3.stats.parsedBlocks === 0,
)

const tableParser = createStreamingMarkdownParser()
const tableStep = tableParser.parse('intro\n\n| a | b |')
ok('pipeline repairs a table tail', tableStep.text === 'intro\n\n| a | b |\n| --- | --- |' && tableStep.openTable)
ok('pipeline tree contains the repaired table', Boolean(find(tableStep.tree, 'table')))

const stateless = parseMarkdownStreaming('Hello **wor')
ok('stateless streaming parse repairs', stateless.text === 'Hello **wor**' && Boolean(find(stateless.tree, 'strong')))

const emptyParse = parseMarkdownStreaming('')
ok(
  'stateless streaming parse of empty text is a root',
  emptyParse.tree.type === 'root' && emptyParse.tree.children.length === 0,
)

// ---------------------------------------------------------------------------
// Character-by-character stream
// ---------------------------------------------------------------------------
const streamedDoc = [
  '# Streamed',
  '',
  'paragraph with **bold** and [link](https://example.com)',
  '',
  '- a',
  '',
  '- b',
  '',
  '| a | b |',
  '| --- | --- |',
  '| 1 | 2 |',
  '',
  '```js',
  'const a = 1',
  '',
  'const b = 2',
  '```',
  '',
].join('\n')
const incremental = createStreamingMarkdownParser()
let everyPrefixParsed = true
for (let end = 0; end <= streamedDoc.length; end += 1) {
  const step = incremental.parse(streamedDoc.slice(0, end))
  if (!step.tree || step.tree.type !== 'root') {
    everyPrefixParsed = false
    break
  }
}
ok('every streaming prefix yields a root tree', everyPrefixParsed)
const streamedFinal = incremental.parse(streamedDoc).tree
ok(
  'streamed final tree matches a direct parse',
  JSON.stringify(shape(streamedFinal)) === JSON.stringify(shape(parseMarkdown(streamedDoc))),
)

// ---------------------------------------------------------------------------
// Existing API compatibility (pipeline + renderer)
// ---------------------------------------------------------------------------
const full = parseMarkdown('# Title\n\n**bold**')
ok('parseMarkdown signature still parses a full document', full.type === 'root' && types(full).includes('heading'))

const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })
const rendered = renderTree(parseMarkdownStreaming('```js\nconst a = 1').tree, h, {
  codeBlock: ({ key, lang, code }) => ({ type: 'code-block', props: { key, lang, code }, children: [] }),
})
ok(
  'repaired streaming tree renders through existing renderTree',
  rendered.some((node) => node.type === 'code-block'),
)

console.log('\nmarkdown stream smoke: ' + checks + ' checks passed')

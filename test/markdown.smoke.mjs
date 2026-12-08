// Smoke test for the markdown pipeline (micromark + mdast + GFM).
// Run: node test/markdown.smoke.mjs

import { parseMarkdown, firstCodeLanguage } from '../src/markdown/pipeline.js'

let checks = 0
const ok = (label, value) => {
  if (!value) throw new Error('FAILED: ' + label)
  checks += 1
  console.log('  ok  ' + label)
}

const types = (node) => (node.children || []).map((child) => child.type)

const source = [
  '# 标题',
  '',
  '段落 with **粗体** and `code`.',
  '',
  '| 名称 | 大小 |',
  '| :--- | ---: |',
  '| a.txt | 1 KB |',
  '',
  '- [ ] 未完成',
  '- [x] 已完成',
  '',
  '```js',
  'const a = 1',
  '```',
].join('\n')

const tree = parseMarkdown(source)
ok('root is an mdast root', tree.type === 'root')
ok('heading parsed', types(tree).includes('heading'))
ok('paragraph parsed', types(tree).includes('paragraph'))
ok('gfm table parsed', types(tree).includes('table'))
ok('task list parsed', types(tree).includes('list'))

const table = tree.children.find((node) => node.type === 'table')
ok('table has alignment', JSON.stringify(table.align).includes('left') && JSON.stringify(table.align).includes('right'))
ok('table keeps rows', table.children.length >= 2)

const list = tree.children.find((node) => node.type === 'list')
ok(
  'list items carry checked state',
  list.children.some((item) => item.checked === false) && list.children.some((item) => item.checked === true),
)

ok('fenced code keeps language', firstCodeLanguage(tree) === 'js')

console.log('\nmarkdown pipeline smoke: ' + checks + ' checks passed')

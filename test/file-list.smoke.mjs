// File-list presentation helpers: sorting, type/size/date labels, properties.
import assert from 'node:assert/strict'
import {
  defaultFileSortDir,
  fileTypeLabel,
  formatDate,
  formatSize,
  nextFileSortDir,
  propertiesFields,
  sortEntries,
} from '../src/files/file-info.js'
import {
  defaultListWidths,
  listColumnTemplate,
  normalizeListWidths,
  resizeListWidth,
} from '../src/files/list-columns.js'
import { clampColumnWidth } from '../src/ui/column-resize.js'
import { SHARED_CSS } from '../src/ui/styles.js'

let checks = 0
const entries = [
  { name: 'b.txt', path: 'C:\\x\\b.txt', dir: false, size: 1536, mtime: 300 },
  { name: 'a.txt', path: 'C:\\x\\a.txt', dir: false, size: 2048, mtime: 100 },
  { name: 'folder', path: 'C:\\x\\folder', dir: true, size: 0, mtime: 200 },
  { name: 'image.png', path: 'C:\\x\\image.png', dir: false, size: 512, mtime: 400 },
]

const byName = sortEntries(entries, 'name', 'asc', false)
assert.deepEqual(
  byName.map((entry) => entry.name),
  ['a.txt', 'b.txt', 'folder', 'image.png'],
)
checks += 1
const byNameDesc = sortEntries(entries, 'name', 'desc', false)
assert.deepEqual(
  byNameDesc.map((entry) => entry.name),
  ['image.png', 'folder', 'b.txt', 'a.txt'],
)
checks += 1
const byNameDirsFirst = sortEntries(entries, 'name', 'asc', true)
assert.equal(byNameDirsFirst[0].name, 'folder')
checks += 1
const byNameDirsFirstDesc = sortEntries(entries, 'name', 'desc', true)
assert.equal(byNameDirsFirstDesc[0].name, 'folder')
checks += 1
assert.equal(byNameDirsFirstDesc[1].name, 'image.png')
checks += 1

const byTime = sortEntries(entries, 'mtime', 'desc', false)
assert.deepEqual(
  byTime.map((entry) => entry.name),
  ['image.png', 'b.txt', 'folder', 'a.txt'],
)
checks += 1
assert.equal(byTime[2].name, 'folder')
checks += 1

const bySize = sortEntries(entries, 'size', 'asc', false)
assert.deepEqual(
  bySize.map((entry) => entry.name),
  ['folder', 'image.png', 'b.txt', 'a.txt'],
)
checks += 1
assert.equal(bySize[1].name, 'image.png')
checks += 1

const byType = sortEntries(entries, 'type', 'asc', false)
assert.equal(byType.length, 4)
checks += 1
assert.ok(byType.findIndex((entry) => entry.name === 'folder') >= 0)
checks += 1

assert.equal(fileTypeLabel(entries[0]), '文本文档')
checks += 1
assert.equal(fileTypeLabel(entries[2]), '文件夹')
checks += 1
assert.equal(formatSize({ size: 0 }), '0 B')
checks += 1
assert.equal(formatSize({ size: 1536 }), '1.5 KB')
checks += 1
assert.equal(formatSize({ dir: true }), '—')
checks += 1
const fixed = new Date(2026, 0, 2, 3, 4).getTime()
assert.equal(formatDate(fixed), '2026/01/02 03:04')
checks += 1
assert.equal(formatDate(0), '—')
checks += 1

const fields = propertiesFields(entries[3])
assert.deepEqual(
  fields.map((field) => field.labelKey),
  ['type', 'modified', 'size', 'location'],
)
checks += 1
assert.equal(fields[0].value, 'PNG 图片')
checks += 1
assert.equal(fields[2].value, '512 B')
checks += 1

const defaults = defaultListWidths()
assert.deepEqual(defaults, { name: 260, mtime: 132, size: 84, type: 110 })
checks += 1
assert.equal(listColumnTemplate(defaults), '24px 260px 132px 84px 110px')
checks += 1
assert.deepEqual(normalizeListWidths({ name: 300, mtime: -1, size: 'x' }), {
  name: 300,
  mtime: 80,
  size: 84,
  type: 110,
})
checks += 1
assert.deepEqual(normalizeListWidths({ name: 9999, mtime: 10, size: 84, type: 110 }), {
  name: 600,
  mtime: 80,
  size: 84,
  type: 110,
})
checks += 1
const resized = resizeListWidth(defaults, 'size', 140)
assert.equal(resized.size, 140)
checks += 1
assert.equal(defaults.size, 84)
checks += 1
assert.deepEqual(resizeListWidth(defaults, 'nope', 200), defaults)
checks += 1
assert.equal(listColumnTemplate(normalizeListWidths({})), '24px 260px 132px 84px 110px')
checks += 1
assert.equal(clampColumnWidth(120, { width: 200, minWidth: 80, maxWidth: 300 }), 120)
checks += 1
assert.equal(clampColumnWidth(1, { width: 200, minWidth: 80, maxWidth: 300 }), 80)
checks += 1
assert.equal(clampColumnWidth(999, { width: 200, minWidth: 80, maxWidth: 300 }), 300)
checks += 1
assert.equal(clampColumnWidth('bad', { width: 200, minWidth: 80, maxWidth: 300 }), 200)
checks += 1

const listRuleMatch = SHARED_CSS.match(/\.fm-list\{[^}]*\}/)
assert.ok(listRuleMatch, '.fm-list rule exists in SHARED_CSS')
checks += 1
assert.ok(
  listRuleMatch[0].includes('width:max-content;min-width:100%'),
  '.fm-list expands to widest column so .fm-win-body owns scrollbars',
)
checks += 1
assert.ok(!listRuleMatch[0].includes('overflow'), '.fm-list must keep overflow visible or sticky header stops pinning')
checks += 1
assert.ok(SHARED_CSS.includes('.fm-list-head{position:sticky;top:0;'), '.fm-list-head stays sticky at top:0')
checks += 1

assert.equal(defaultFileSortDir('mtime'), 'desc')
assert.equal(defaultFileSortDir('size'), 'desc')
assert.equal(defaultFileSortDir('name'), 'asc')
assert.equal(defaultFileSortDir('type'), 'asc')
assert.equal(nextFileSortDir('name', 'asc', 'mtime'), 'desc')
assert.equal(nextFileSortDir('mtime', 'desc', 'mtime'), 'asc')
assert.equal(nextFileSortDir('mtime', 'asc', 'mtime'), 'desc')
assert.equal(nextFileSortDir('name', 'asc', 'size'), 'desc')
assert.equal(nextFileSortDir('mtime', 'desc', 'name'), 'asc')
checks += 9

console.log('file-list smoke: ' + checks + ' checks passed')

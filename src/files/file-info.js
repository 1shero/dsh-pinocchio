// File-list presentation and sorting. Pure functions so both the grid/list
// views and the context-menu properties dialog agree on labels and order.

const TYPE_NAMES = Object.freeze(
  Object.assign(Object.create(null), {
    txt: '文本文档',
    log: '日志文件',
    md: 'Markdown 文档',
    json: 'JSON 文件',
    xml: 'XML 文件',
    yaml: 'YAML 文件',
    yml: 'YAML 文件',
    js: 'JavaScript 文件',
    mjs: 'JavaScript 文件',
    cjs: 'JavaScript 文件',
    ts: 'TypeScript 文件',
    tsx: 'TypeScript 文件',
    jsx: 'JavaScript 文件',
    py: 'Python 文件',
    java: 'Java 文件',
    c: 'C 源文件',
    h: 'C 头文件',
    cpp: 'C++ 源文件',
    hpp: 'C++ 头文件',
    cs: 'C# 文件',
    go: 'Go 文件',
    rs: 'Rust 文件',
    sh: 'Shell 脚本',
    ps1: 'PowerShell 脚本',
    html: 'HTML 文件',
    htm: 'HTML 文件',
    css: 'CSS 文件',
    scss: 'SCSS 文件',
    png: 'PNG 图片',
    jpg: 'JPEG 图片',
    jpeg: 'JPEG 图片',
    gif: 'GIF 图片',
    webp: 'WebP 图片',
    bmp: 'BMP 图片',
    svg: 'SVG 图片',
    ico: '图标文件',
    pdf: 'PDF 文档',
    doc: 'Word 文档',
    docx: 'Word 文档',
    xls: 'Excel 表格',
    xlsx: 'Excel 表格',
    ppt: 'PowerPoint 演示文稿',
    pptx: 'PowerPoint 演示文稿',
    zip: 'ZIP 压缩包',
    rar: 'RAR 压缩包',
    '7z': '7z 压缩包',
    tar: 'TAR 归档',
    gz: 'GZip 压缩包',
    exe: 'Windows 应用程序',
    dll: '动态链接库',
    lnk: '快捷方式',
    mp3: 'MP3 音频',
    wav: 'WAV 音频',
    flac: 'FLAC 音频',
    mp4: 'MP4 视频',
    mkv: 'MKV 视频',
    avi: 'AVI 视频',
  }),
)

export const SORT_OPTIONS = [
  { key: 'name', labelKey: 'name' },
  { key: 'mtime', labelKey: 'modified' },
  { key: 'size', labelKey: 'size' },
  { key: 'type', labelKey: 'type' },
]

export function defaultFileSortDir(key) {
  return key === 'mtime' || key === 'size' ? 'desc' : 'asc'
}

export function nextFileSortDir(currentKey, currentDir, nextKey) {
  if (nextKey === currentKey) return currentDir === 'desc' ? 'asc' : 'desc'
  return defaultFileSortDir(nextKey)
}

/** Human-readable type; folders are not "0 KB files". */
export function fileTypeLabel(entry) {
  if (!entry) return ''
  if (entry.dir) return '文件夹'
  const name = String(entry.name || '')
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return '文件'
  const ext = name.slice(dot + 1).toLowerCase()
  return TYPE_NAMES[ext] || (ext ? ext.toUpperCase() + ' 文件' : '文件')
}

/** Fixed, locale-independent date used by the list and properties dialog. */
export function formatDate(value) {
  const ms = Number(value) || 0
  if (!ms) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (part) => String(part).padStart(2, '0')
  return (
    date.getFullYear() +
    '/' +
    pad(date.getMonth() + 1) +
    '/' +
    pad(date.getDate()) +
    ' ' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes())
  )
}

export function formatSize(entry) {
  if (!entry || entry.dir) return '—'
  const bytes = Math.max(0, Number(entry.size) || 0)
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB'
  return (bytes / 1024 / 1024 / 1024).toFixed(1) + ' GB'
}

/**
 * Sort by the chosen column. `dir` is 'asc' or 'desc'. With `dirsFirst` the
 * directories form their own group at the top; otherwise every entry participates
 * in the same comparison.
 */
export function sortEntries(entries, key = 'name', dir = 'asc', dirsFirst = true) {
  const list = Array.isArray(entries) ? entries.slice() : []
  const direction = dir === 'desc' ? -1 : 1
  const compareName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh', { numeric: true })
  return list.sort((a, b) => {
    if (dirsFirst && Boolean(a.dir) !== Boolean(b.dir)) return a.dir ? -1 : 1
    let result = 0
    if (key === 'mtime') result = (Number(a.mtime) || 0) - (Number(b.mtime) || 0)
    else if (key === 'size') result = (Number(a.size) || 0) - (Number(b.size) || 0)
    else if (key === 'type') result = fileTypeLabel(a).localeCompare(fileTypeLabel(b), 'zh')
    else result = compareName(a, b)
    if (result === 0 && key !== 'name') result = compareName(a, b)
    return result * direction
  })
}

/**
 * Split a regular filename into stem + extension so list view can truncate the
 * stem with an ellipsis while keeping the file extension visible.
 * Directories, dotfiles, and extensionless names stay intact (`ext === ''`).
 */
export function splitFileNameForDisplay(entry) {
  const name = String((entry && entry.name) || '')
  if (!name || (entry && entry.dir)) return { stem: name, ext: '' }
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot >= name.length - 1) return { stem: name, ext: '' }
  const ext = name.slice(dot)
  if (ext.length > 12) return { stem: name, ext: '' }
  return { stem: name.slice(0, dot), ext }
}

/** Rows for the properties dialog: label dictionary key + formatted value. */
export function propertiesFields(entry) {
  return [
    { labelKey: 'type', value: fileTypeLabel(entry) },
    { labelKey: 'modified', value: formatDate(entry && entry.mtime) },
    { labelKey: 'size', value: formatSize(entry) },
    { labelKey: 'location', value: (entry && entry.path) || '' },
  ]
}

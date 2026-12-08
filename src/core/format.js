// Pure formatting helpers used by the file list, preview header and AI rows.
// They never throw: bad input degrades to an empty/zero label.

/** Map a file extension to a shiki language id, or '' when unknown. */
export function previewLanguage(name) {
  const base =
    String(name || '')
      .split(/[\\/]/)
      .pop() || ''
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
  const map = {
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    jsx: 'jsx',
    ts: 'typescript',
    tsx: 'tsx',
    json: 'json',
    css: 'css',
    scss: 'scss',
    html: 'html',
    htm: 'html',
    xml: 'xml',
    svg: 'xml',
    py: 'python',
    rb: 'ruby',
    go: 'go',
    rs: 'rust',
    java: 'java',
    kt: 'kotlin',
    c: 'c',
    h: 'c',
    cpp: 'cpp',
    hpp: 'cpp',
    cs: 'csharp',
    php: 'php',
    lua: 'lua',
    sh: 'bash',
    ps1: 'powershell',
    bat: 'bat',
    cmd: 'bat',
    sql: 'sql',
    yml: 'yaml',
    yaml: 'yaml',
    toml: 'toml',
    ini: 'ini',
  }
  return map[ext] || ''
}

/** Markdown previews use the full renderer; everything else is plain text/code. */
export function isMarkdownName(name) {
  return /\.(md|markdown)$/i.test(String(name || ''))
}

const KIB = 1024
const MIB = 1024 * 1024
const TOKENS_PER_KILO = 1000
const TOKENS_PER_MILLION = 1000000

/** Round to one decimal place so a unit boundary is decided on the printed value. */
function oneDecimal(value) {
  return Math.round(value * 10) / 10
}

/** Compact byte label for the preview header. */
export function formatBytes(value) {
  const bytes = Number(value) || 0
  if (bytes < KIB) return bytes + ' B'
  const kilobytes = Math.round(bytes / KIB)
  // Rounding must not print `1024 KB`: past the boundary the label moves to MB.
  if (kilobytes < KIB) return kilobytes + ' KB'
  return oneDecimal(bytes / MIB) + ' MB'
}

const GIB = MIB * 1024
const TIB = GIB * 1024

/** Human-readable byte label scaling through GB and TB for status meta & properties. */
export function formatDiskBytes(value) {
  const bytes = Number(value)
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < KIB) return Math.round(bytes) + ' B'
  const kb = bytes / KIB
  if (kb < 1024) return (kb >= 100 ? Math.round(kb) : oneDecimal(kb)) + ' KB'
  const mb = bytes / MIB
  if (mb < 1024) return (mb >= 100 ? Math.round(mb) : oneDecimal(mb)) + ' MB'
  const gb = bytes / GIB
  if (gb < 1024) return oneDecimal(gb) + ' GB'
  return oneDecimal(bytes / TIB) + ' TB'
}

/** Short token label ('12k tok') for a turn's usage. */
export function formatTokens(total) {
  const value = Number(total) || 0
  if (!value) return ''
  if (value >= TOKENS_PER_KILO) {
    const kilo = Math.round(value / TOKENS_PER_KILO)
    // Rounding must not print `1000k`: past the boundary the label moves to M.
    if (value < TOKENS_PER_MILLION && kilo < TOKENS_PER_KILO) return kilo + 'k tok'
    const millions = oneDecimal(value / TOKENS_PER_MILLION)
    if (millions < 10) return millions.toFixed(1) + 'M tok'
    return Math.round(value / TOKENS_PER_MILLION) + 'M tok'
  }
  return value + ' tok'
}

/** HH:mm for a message timestamp; '' when missing/unparseable. */
export function rowTime(row) {
  if (!row || !row.time) return ''
  const stamp = new Date(row.time)
  if (Number.isNaN(stamp.getTime())) return ''
  const pad = (value) => String(value).padStart(2, '0')
  return pad(stamp.getHours()) + ':' + pad(stamp.getMinutes())
}

/** Number of lines in a string (0 for non-strings). */
export function lineCount(value) {
  if (typeof value !== 'string' || value.length === 0) return 0
  return value.split('\n').length
}

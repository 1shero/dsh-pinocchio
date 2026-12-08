/**
 * Preview classification, kept pure so the rules are unit-tested.
 *
 * The file window shows a preview pane for a single selected entry. What can be
 * previewed is decided here, not in the RPC layer, so the client and the host
 * agree on limits and on "unsupported" wording.
 */

import fs from 'node:fs'
import readline from 'node:readline'

export const TEXT_LIMIT = 256 * 1024
export const IMAGE_LIMIT = 64 * 1024 * 1024
export const PDF_LIMIT = 64 * 1024 * 1024
export const OFFICE_LIMIT = 64 * 1024 * 1024
export const OFFICE_EXTENSIONS = new Set(['doc', 'docx', 'odt', 'ppt', 'pptx', 'odp', 'xls', 'xlsx', 'ods'])
export const ARCHIVE_EXTENSIONS = new Set(['zip', 'tar', 'tgz', '7z'])

// The preview pane is an optional component (see lib/preview-component.js): when
// its patch entry is disabled the panel hides the button and the host refuses the
// action, exactly like thumbnails.
let previewEnabled = false

export function setPreviewActive(value) {
  previewEnabled = Boolean(value)
}

export function previewActive() {
  return previewEnabled
}

const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'xml',
  'yml',
  'yaml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'env',
  'log',
  'csv',
  'tsv',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'php',
  'lua',
  'sh',
  'ps1',
  'bat',
  'cmd',
  'sql',
  'gitignore',
  'editorconfig',
  'properties',
  'gradle',
  'makefile',
  'srt',
])

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'avif', 'ico'])

/** Lower-cased extension without the dot, or '' when the name has none. */
export function extensionOf(name) {
  const base =
    String(name || '')
      .split(/[\\/]/)
      .pop() || ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/**
 * Decide how a file should be previewed.
 * @param {{name?: string, size?: number, dir?: boolean}} entry
 * @returns {{kind: 'text'|'image'|'pdf'|'office'|'unsupported'|'dir', oversized?: boolean, reason?: string}}
 */
export function classifyPreview(entry) {
  const item = entry || {}
  if (item.dir) return { kind: 'dir', reason: '目录不支持预览' }
  const ext = extensionOf(item.name)
  const size = Number(item.size) || 0
  if (ext === 'pdf') {
    // PDFs never become "unsupported": the streaming route can show any size in the
    // browser viewer, so an oversized file just skips the rendered thumbnail.
    // `oversized` is a read-only hint for the host: it skips the render without
    // recomputing the limit (this module owns every preview limit).
    if (size > PDF_LIMIT) return { kind: 'pdf', oversized: true, reason: '文件超过 64MB，未生成缩略图' }
    return { kind: 'pdf' }
  }
  if (OFFICE_EXTENSIONS.has(ext)) {
    // Rendered through the bundled LibreOfficeKit as a page image.
    if (size > OFFICE_LIMIT) return { kind: 'unsupported', reason: 'Office 文件超过 64MB，未生成预览' }
    return { kind: 'office' }
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    if (size > IMAGE_LIMIT) return { kind: 'unsupported', reason: '图片超过 64MB' }
    return { kind: 'image' }
  }
  const lowerName = String(item.name || '').toLowerCase()
  if (ARCHIVE_EXTENSIONS.has(ext) || lowerName.endsWith('.tar.gz')) {
    return { kind: 'archive' }
  }
  if (TEXT_EXTENSIONS.has(ext) || ext === '') {
    if (size > TEXT_LIMIT) return { kind: 'text', reason: '文件较大，仅显示前 256KB' }
    return { kind: 'text' }
  }
  return { kind: 'unsupported', reason: '不支持预览此类型' }
}

/** How many bytes of a text file may be read for preview. */
export function textReadLimit(size) {
  const limit = Number(size) || 0
  return limit > TEXT_LIMIT ? TEXT_LIMIT : limit
}

/**
 * Stream a large text file line-by-line and return a `±radius` window around
 * `targetLineStart..targetLineEnd` (1-based). Clamps cleanly when the target
 * exceeds total lines without loading the entire file into memory.
 */
export async function readTextLineWindow(filePath, targetLineStart, targetLineEnd, options = {}) {
  const radius = Math.max(10, Math.min(1000, Math.round(Number(options && options.radius) || 200)))
  const maxWindowLines = radius * 2 + 200
  const reqStart = Math.max(1, Math.round(Number(targetLineStart) || 1))
  const reqEnd = Math.max(reqStart, Math.round(Number(targetLineEnd) || reqStart))
  const winStart = Math.max(1, reqStart - radius)
  const winEnd = Math.min(winStart + maxWindowLines - 1, reqEnd + radius)

  const stream = fs.createReadStream(filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  const captured = []
  const tailCap = Math.min(maxWindowLines, radius * 2 + 1)
  const tail = []
  let lineNo = 0

  try {
    for await (const line of rl) {
      lineNo += 1
      if (lineNo >= winStart && lineNo <= winEnd) {
        captured.push(line)
      }
      if (captured.length === 0) {
        tail.push(line)
        if (tail.length > tailCap) tail.shift()
      }
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  const totalLines = lineNo
  if (totalLines === 0) {
    return { text: '', lineOffset: 1, lineEnd: 1, totalLines: 0, targetLine: 1, windowed: true }
  }
  if (captured.length > 0) {
    const actualStart = winStart
    const actualEnd = actualStart + captured.length - 1
    return {
      text: captured.join('\n'),
      lineOffset: actualStart,
      lineEnd: actualEnd,
      totalLines,
      targetLine: Math.min(reqStart, totalLines),
      windowed: true,
    }
  }
  // Target was past EOF: return clamped tail window.
  const actualStart = Math.max(1, totalLines - tail.length + 1)
  return {
    text: tail.join('\n'),
    lineOffset: actualStart,
    lineEnd: totalLines,
    totalLines,
    targetLine: totalLines,
    windowed: true,
  }
}

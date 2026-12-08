// mdast → h() renderer. Same node coverage the host renders: headings,
// paragraphs, GFM tables, task lists, fenced code, quotes, rules, and the
// inline set (strong / emphasis / delete / inlineCode / link / break / image).
//
// `h` is the client's createElement helper; `options.codeBlock` supplies the
// code-block component (language label + copy button) so this module stays
// independent of the UI layer. `options.openFence` marks the last top-level
// code node as the still-open fence of a streaming message, so the code block
// can show its placeholder instead of an empty card.
//
// Local file-link parsing & link icon classification ported from deepseek-harness
// `packages/client/ui-primitives/src/markdown/file-link.ts` & `LinkIcon.tsx`.
import { extractDisplayMathBlock, renderMathNode, renderTextWithMath } from './math.js'

const CODE_LINK_EXTS = Object.freeze({
  js: 1,
  mjs: 1,
  cjs: 1,
  ts: 1,
  tsx: 1,
  jsx: 1,
  py: 1,
  rb: 1,
  go: 1,
  rs: 1,
  java: 1,
  kt: 1,
  c: 1,
  h: 1,
  cpp: 1,
  hpp: 1,
  cc: 1,
  cs: 1,
  php: 1,
  sh: 1,
  bash: 1,
  zsh: 1,
  ps1: 1,
  pwsh: 1,
  sql: 1,
  html: 1,
  htm: 1,
  css: 1,
  scss: 1,
  less: 1,
  json: 1,
  yaml: 1,
  yml: 1,
  toml: 1,
  xml: 1,
  vue: 1,
  svelte: 1,
  swift: 1,
  dart: 1,
  lua: 1,
  r: 1,
  scala: 1,
})
const IMAGE_LINK_EXTS = Object.freeze({
  png: 1,
  jpg: 1,
  jpeg: 1,
  gif: 1,
  webp: 1,
  svg: 1,
  bmp: 1,
  ico: 1,
  avif: 1,
  tif: 1,
  tiff: 1,
})
const DOC_LINK_EXTS = Object.freeze({
  pdf: 1,
  doc: 1,
  docx: 1,
  xls: 1,
  xlsx: 1,
  csv: 1,
  ppt: 1,
  pptx: 1,
  rtf: 1,
  odt: 1,
  ods: 1,
  odp: 1,
})

export function isExplicitFilePath(value) {
  return /^(?:[\\/]|\.{1,2}[\\/]|[a-z]:[\\/])/i.test(String(value || ''))
}

function canParseAbsoluteUrl(value) {
  try {
    new URL(value)
    return true
  } catch {
    return false
  }
}

export function isHttpUrl(value) {
  try {
    const parsed = new URL(String(value || ''))
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function isAbsoluteFilePath(value) {
  const s = String(value || '')
  return s.startsWith('/') || /^[A-Za-z]:[/\\]/.test(s) || s.startsWith('\\\\')
}

export function resolveLocalPath(cwd, filePath) {
  const target = String(filePath || '')
  if (!target || isAbsoluteFilePath(target) || !cwd) return target
  const root = String(cwd).replace(/[/\\]+$/, '')
  const isWinDrive = /^[A-Za-z]:(?:[/\\]|$)/.test(root)
  const sep = isWinDrive && root.includes('\\') ? '\\' : '/'
  let prefix = ''
  let baseParts = []
  if (isWinDrive) {
    prefix = root.slice(0, 2) + sep
    baseParts = root
      .slice(2)
      .split(/[/\\]+/)
      .filter(Boolean)
  } else if (root.startsWith('/')) {
    prefix = '/'
    baseParts = root
      .slice(1)
      .split(/[/\\]+/)
      .filter(Boolean)
  } else {
    baseParts = root.split(/[/\\]+/).filter(Boolean)
  }
  const relParts = target.split(/[/\\]+/)
  const stack = baseParts.slice()
  for (const part of relParts) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (stack.length > 0) stack.pop()
      continue
    }
    stack.push(part)
  }
  if (!prefix) return stack.join(sep)
  return prefix + stack.join(sep)
}

export function headingSlug(text) {
  return String(text == null ? '' : text)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function nodePlainText(node) {
  if (!node || typeof node !== 'object') return ''
  if (typeof node.value === 'string') return node.value
  if (!Array.isArray(node.children)) return ''
  return node.children.map(nodePlainText).join('')
}

/**
 * Resolve a Markdown image destination to a displayable URL (mirrors native
 * `@deepseek-ai/dsh-util-workspace-path` `fileMediaUrl` + `AssistantMarkdown`).
 */
export function resolveMarkdownImageUrl(url, cwd, baseUri) {
  const raw = String(url == null ? '' : url).trim()
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'data:' ||
      parsed.protocol === 'blob:'
    ) {
      return raw
    }
  } catch {
    /* Relative or filesystem path handled below. */
  }
  const file = parseFileLink(raw)
  if (!file || !file.path) return ''
  const absPath = resolveLocalPath(cwd, file.path)
  if (!isAbsoluteFilePath(absPath) || /^[/\\]{2}/.test(absPath) || /[\u0000-\u001f\u007f]/.test(absPath)) {
    return ''
  }
  const base =
    typeof baseUri === 'string' && baseUri
      ? baseUri
      : typeof document !== 'undefined' && document && document.baseURI
        ? document.baseURI
        : ''
  if (!base || (!/^https?:/i.test(base) && !base.startsWith('dsh-app://app/'))) return ''
  try {
    return new URL('api/file?path=' + encodeURIComponent(absPath), base).href
  } catch {
    return ''
  }
}

/**
 * Decode a local file destination (relative, rooted, Windows drive, or `file://`)
 * with optional `#L12` / `#L12-L20` / `:12` suffix.
 */
export function parseFileLink(value) {
  const raw = String(value == null ? '' : value)
  if (!raw) return undefined
  const hash = raw.indexOf('#')
  const destination = hash < 0 ? raw : raw.slice(0, hash)
  const fragment = hash < 0 ? '' : raw.slice(hash + 1)
  if (destination.includes('?')) return undefined
  if (/^file:\/\//i.test(destination)) {
    try {
      const url = new URL(destination)
      let filePath = decodeURIComponent(url.pathname || '')
      if (/^\/[a-zA-Z]:/.test(filePath)) filePath = filePath.slice(1)
      if (!filePath || /[\u0000-\u001f\u007f]/.test(filePath)) return undefined
      const match = fragment ? /^L(\d+)(?:-L(\d+))?$/.exec(fragment) : null
      if (!match) return { path: filePath }
      const line = Number(match[1])
      const end = match[2] === undefined ? line : Number(match[2])
      if (!Number.isSafeInteger(line) || !Number.isSafeInteger(end) || line < 1 || end < line) return { path: filePath }
      return { path: filePath, line }
    } catch {
      return undefined
    }
  }
  let filePath
  try {
    filePath = decodeURIComponent(destination)
  } catch {
    return undefined
  }
  if (filePath.length === 0 || /[\u0000-\u001f\u007f]/.test(filePath)) return undefined
  if (!isExplicitFilePath(filePath) && canParseAbsoluteUrl(filePath)) return undefined
  const suffix = hash < 0 ? /:(\d+)(?::\d+|-(\d+))?$/.exec(destination) : null
  if (suffix !== null) filePath = filePath.slice(0, -suffix[0].length)
  if (filePath.length === 0) return undefined
  const match = suffix || (fragment ? /^L(\d+)(?:-L(\d+))?$/.exec(fragment) : null)
  if (!match) return { path: filePath }
  const line = Number(match[1])
  const end = match[2] === undefined ? line : Number(match[2])
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(end) || line < 1 || end < line) return { path: filePath }
  return { path: filePath, line }
}

export function classifyLinkPath(filePath) {
  const value = String(filePath || '')
  if (/[\\/]$/.test(value)) return 'folder'
  const base = value.replace(/^.*[\\/]/, '')
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return 'other'
  const ext = base.slice(dot + 1).toLowerCase()
  if (CODE_LINK_EXTS[ext] === 1) return 'code'
  if (IMAGE_LINK_EXTS[ext] === 1) return 'image'
  if (DOC_LINK_EXTS[ext] === 1) return 'document'
  return 'other'
}

/** Lightweight inline SVG fallback matching native `LinkIconMedium` (16x16, 1.3px stroke). */
export function renderLinkIconFallback(h, kind, size = 14) {
  const common = {
    width: size,
    height: size,
    className: 'fm-ai-link-icon',
    viewBox: '0 0 16 16',
    fill: 'none',
    'aria-hidden': 'true',
    strokeWidth: 1.3,
  }
  if (kind === 'url') {
    return h(
      'svg',
      common,
      h('circle', { cx: 8, cy: 8, r: 5.8, stroke: 'currentColor' }),
      h('ellipse', { cx: 8, cy: 8, rx: 2.8, ry: 5.8, stroke: 'currentColor' }),
      h('path', { d: 'M2.4 8h11.2', stroke: 'currentColor' }),
    )
  }
  if (kind === 'folder') {
    return h(
      'svg',
      common,
      h('path', {
        d: 'M2 4.4C2 3.63 2.63 3 3.4 3h3l1.3 1.5h4.9c.77 0 1.4.63 1.4 1.4v5.7c0 .77-.63 1.4-1.4 1.4H3.4c-.77 0-1.4-.63-1.4-1.4V4.4Z',
        stroke: 'currentColor',
      }),
    )
  }
  if (kind === 'code') {
    return h(
      'svg',
      common,
      h('path', {
        d: 'M5.5 4.5 2.2 8l3.3 3.5',
        stroke: 'currentColor',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }),
      h('path', {
        d: 'M10.5 4.5 13.8 8l-3.3 3.5',
        stroke: 'currentColor',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }),
      h('path', { d: 'M9 3.5 7 12.5', stroke: 'currentColor', strokeLinecap: 'round' }),
    )
  }
  if (kind === 'image') {
    return h(
      'svg',
      common,
      h('path', {
        d: 'M12.43 2.38H3.57c-1.1 0-2 .9-2 2v7.24c0 1.1.9 2 2 2h8.86c1.1 0 2-.9 2-2V4.38c0-1.1-.9-2-2-2Z',
        stroke: 'currentColor',
      }),
      h('circle', { cx: 10.54, cy: 5.84, r: 1.19, stroke: 'currentColor' }),
      h('path', {
        d: 'M1.6 9.28 4.18 7.38c.4-.29.95-.25 1.3.09l2.85 2.84c.33.32.83.38 1.22.15l1.33-.8c.37-.22.84-.18 1.16.09l2.24 1.89',
        stroke: 'currentColor',
      }),
    )
  }
  if (kind === 'document') {
    return h(
      'svg',
      common,
      h('path', {
        d: 'M3.52 14.51h8.96c.59 0 1.06-.48 1.06-1.06V5.97c0-.28-.11-.56-.32-.76L9.71 1.79a1.06 1.06 0 0 0-.74-.3H3.52c-.59 0-1.06.48-1.06 1.06v10.89c0 .59.48 1.07 1.06 1.07Z',
        stroke: 'currentColor',
      }),
      h('path', { d: 'M8.9 1.61v3.26c0 .59.48 1.06 1.07 1.06h3.53', stroke: 'currentColor' }),
      h('path', { d: 'M4.31 8.76h3.52M4.31 11.37h5.05', stroke: 'currentColor', strokeLinecap: 'round' }),
    )
  }
  return h(
    'svg',
    common,
    h('path', {
      d: 'M3.75 14.27h8.5c.53 0 .95-.43.95-.95V5.92c0-.26-.1-.51-.29-.68L9.59 2a.95.95 0 0 0-.66-.27H3.75c-.53 0-.95.43-.95.95v10.64c0 .52.43.95.95.95Z',
      stroke: 'currentColor',
    }),
    h('path', { d: 'M8.85 1.84v3.1c0 .53.43.96.95.96h3.36', stroke: 'currentColor' }),
  )
}

function buildLinkIcon(h, options, kind, href) {
  if (options && typeof options.renderLinkIcon === 'function') {
    return options.renderLinkIcon({ kind, href })
  }
  return renderLinkIconFallback(h, kind, 14)
}

export function renderTree(tree, h, options = {}) {
  const nodes = tree && Array.isArray(tree.children) ? tree.children : []
  const last = nodes.length - 1
  // Only the final block can still be streaming; a code node anywhere else is
  // settled. The key stays identical either way, so the React tree reconciles
  // instead of remounting the block when the fence finally closes.
  const scoped =
    options.openFence && last >= 0 && nodes[last].type === 'code'
      ? Object.assign({}, options, { openFenceKey: 'md' + last })
      : options
  return nodes.map((node, index) => renderNode(node, h, scoped, 'md' + index))
}

function renderChildren(node, h, options, key) {
  const children = node && Array.isArray(node.children) ? node.children : []
  return children.map((child, index) => renderNode(child, h, options, key + '.' + index))
}

function renderInline(node, h, options, key) {
  return renderChildren(node, h, options, key)
}

function renderNode(node, h, options, key) {
  if (!node || typeof node !== 'object') return null
  switch (node.type) {
    case 'text':
      return renderTextWithMath(h, node.value || '', key + '.mt')
    case 'math':
      return renderMathNode(h, node.value || '', { displayMode: true, key })
    case 'inlineMath':
      return renderMathNode(h, node.value || '', { displayMode: Boolean(node.display), key })
    case 'heading': {
      const level = Math.min(3, Number(node.depth) || 1)
      const slug = headingSlug(nodePlainText(node))
      return h(
        'div',
        { key, className: 'fm-ai-h fm-ai-h' + level, 'data-md-heading': slug || undefined },
        renderInline(node, h, options, key),
      )
    }
    case 'paragraph': {
      const children = Array.isArray(node.children) ? node.children : []
      if (children.length > 0 && children.every((c) => c && (c.type === 'text' || c.type === 'break'))) {
        const rawText = children.map((c) => (c.type === 'break' ? '\n' : c.value || '')).join('')
        const displayTex = extractDisplayMathBlock(rawText)
        if (displayTex) {
          return renderMathNode(h, displayTex, { displayMode: true, key })
        }
      }
      return h('p', { key, className: 'fm-ai-p' }, renderInline(node, h, options, key))
    }
    case 'list':
      return h(
        node.ordered ? 'ol' : 'ul',
        { key, className: 'fm-ai-list' },
        (node.children || []).map((item, index) => {
          const itemKey = key + '.li' + index
          const task = typeof item.checked === 'boolean'
          return h(
            'li',
            { key: itemKey, className: task ? 'fm-ai-task' : undefined },
            task ? (item.checked ? '☑ ' : '☐ ') : null,
            renderChildren(item, h, options, itemKey),
          )
        }),
      )
    case 'blockquote':
      return h('blockquote', { key, className: 'fm-ai-quote' }, renderChildren(node, h, options, key))
    case 'thematicBreak':
      return h('hr', { key, className: 'fm-ai-rule' })
    case 'code': {
      const code = node.value || ''
      const lang = node.lang || ''
      const openFence = options.openFence && options.openFenceKey === key ? options.openFence : null
      if (typeof options.codeBlock === 'function') return options.codeBlock({ key, lang, code, openFence })
      return h('pre', { key, className: 'fm-ai-code' }, h('code', null, code))
    }
    case 'table':
      return renderTable(node, h, options, key)
    case 'strong':
      return h('strong', { key }, renderChildren(node, h, options, key))
    case 'emphasis':
      return h('em', { key }, renderChildren(node, h, options, key))
    case 'delete':
      return h('del', { key }, renderChildren(node, h, options, key))
    case 'inlineCode': {
      const raw = node.value || ''
      const mention = raw && typeof options.resolveFileMention === 'function' ? options.resolveFileMention(raw) : null
      if (mention && mention.path) {
        const classify = typeof options.classifyLinkPath === 'function' ? options.classifyLinkPath : classifyLinkPath
        const icon = buildLinkIcon(h, options, classify(mention.path))
        return h(
          'code',
          { key, className: 'fm-ai-inline-code fm-ai-file-mention-code' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-ai-file-mention',
              title: mention.path,
              onClick: (event) => {
                event.stopPropagation()
                if (typeof options.onOpenFile === 'function') options.onOpenFile(mention.path)
              },
            },
            icon,
            raw,
          ),
        )
      }
      return h('code', { key, className: 'fm-ai-inline-code' }, raw)
    }
    case 'link': {
      const url = String(node.url || '')
      if (url.startsWith('#')) {
        const anchor = url.slice(1)
        return h(
          'a',
          {
            key,
            className: 'fm-ai-link fm-ai-anchor-link',
            href: url,
            'data-anchor': anchor,
            onClick: (event) => {
              if (event && typeof event.preventDefault === 'function') event.preventDefault()
              if (typeof options.onAnchor === 'function') options.onAnchor(anchor)
            },
          },
          renderChildren(node, h, options, key),
        )
      }
      const fileLink = parseFileLink(url)
      const classify = typeof options.classifyLinkPath === 'function' ? options.classifyLinkPath : classifyLinkPath
      if (fileLink) {
        const icon = buildLinkIcon(h, options, classify(fileLink.path))
        return h(
          'a',
          {
            key,
            className: 'fm-ai-link fm-ai-file-link',
            href: url,
            title: fileLink.path,
            'data-file-path': fileLink.path,
            'data-file-line': fileLink.line || undefined,
            onClick: (event) => {
              // Always suppress native document navigation for local file links so an
              // unhandled link can never navigate the Electron/WebView window to black.
              if (event && typeof event.preventDefault === 'function') event.preventDefault()
              if (typeof options.onOpenFile === 'function') {
                options.onOpenFile(fileLink.path, fileLink.line)
              }
            },
          },
          icon,
          renderChildren(node, h, options, key),
        )
      }
      const icon = isHttpUrl(url) ? buildLinkIcon(h, options, 'url', url) : null
      return h(
        'a',
        { key, className: 'fm-ai-link', href: url, target: '_blank', rel: 'noopener noreferrer' },
        icon,
        renderChildren(node, h, options, key),
      )
    }
    case 'break':
      return h('br', { key })
    case 'image': {
      const url = String(node.url || '')
      const alt = String(node.alt || '')
      if (typeof options.renderImage === 'function') {
        return options.renderImage({ key, url, alt })
      }
      const src = resolveMarkdownImageUrl(url, options.cwd, options.baseUri)
      if (src) {
        return h('img', {
          key,
          className: 'fm-ai-md-img',
          src,
          alt,
          loading: 'lazy',
          decoding: 'async',
          referrerPolicy: 'no-referrer',
        })
      }
      return h('span', { key, className: 'fm-ai-md-img-alt' }, alt || url || '图片')
    }
    case 'html':
      return null
    default:
      return node.children && node.children.length > 0 ? renderChildren(node, h, options, key) : null
  }
}

function renderTable(node, h, options, key) {
  const rows = node.children || []
  const aligns = Array.isArray(node.align) ? node.align : []
  // Column count comes from the widest row; `align` can be shorter than the
  // header when the streaming delimiter row was repaired.
  const columns = rows.reduce((max, row) => Math.max(max, (row.children || []).length), 0)
  const cell = (row, cellNode, index, tag) =>
    h(
      tag,
      {
        key: key + '-' + tag + index,
        style: { textAlign: aligns[index] || 'left' },
      },
      renderChildren(cellNode, h, options, key + '-' + tag + index),
    )
  const head =
    rows.length > 0
      ? h(
          'thead',
          null,
          h(
            'tr',
            null,
            (rows[0].children || []).map((cellNode, index) => cell(rows[0], cellNode, index, 'th')),
          ),
        )
      : null
  const body =
    rows.length > 1
      ? h(
          'tbody',
          null,
          rows.slice(1).map((row, rowIndex) =>
            h(
              'tr',
              { key: key + '-tr' + rowIndex },
              (row.children || []).map((cellNode, index) => cell(row, cellNode, index, 'td')),
            ),
          ),
        )
      : null
  // 4+ column tables get a readable minimum width (the native wide-table
  // case). The message body already spans the whole AI panel, so there is no
  // wider transcript column to break out into; the scaled-down equivalent is a
  // table that may exceed the panel and scroll horizontally in its own wrap,
  // instead of squeezing every column into a sliver. Narrower tables keep the
  // exact previous props, so normal Markdown does not change.
  const wide = columns >= 4
  const wrapProps = { key, className: wide ? 'fm-ai-table-wrap fm-ai-table-wide' : 'fm-ai-table-wrap' }
  if (wide) {
    wrapProps['data-table-columns'] = columns
    wrapProps.style = { '--fm-table-columns': String(columns) }
  }
  return h('div', wrapProps, h('table', { className: 'fm-ai-table' }, head, body))
}

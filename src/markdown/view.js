// Markdown rendering for chat rows and previews: block renderer + code blocks.
//
// `renderMarkdown` uses `createStreamingMarkdownParser`, not the stateless
// parser: the tail of a growing message is repaired on every call, while the
// mdast subtrees of completed blocks are reused. Calls may name the stream with
// `{sessionId, messageId, blockIndex}` (chat rows do), which keeps one parser
// per message block; the live tail additionally passes `streaming: true`, which
// forwards the repair's open-fence descriptor to the code block so it can show
// its "generating" placeholder. Unnamed calls (preview/legacy call sites) are
// matched by exact text and by "the previous text is a prefix of the new text".
//
// Cache lifetime belongs to this factory instance:
//   - a replaced snapshot (text no longer extends the cached text) resets the
//     parser before re-parsing, so an older revision can never be shown;
//   - `resetMarkdownCache(sessionId?)` drops one session (or everything) and is
//     the hook a session switch should call;
//   - `dispose()` releases every tree when the plugin view unloads;
//   - the cache is an LRU bounded by `markdownCacheLimit` (default 24) and
//     oversized documents (>128 KiB) are never cached.
// Any parser or render error drops the affected stream and falls back to the
// stateless `parseMarkdownStreaming`, then to the legacy renderer, so a broken
// Markdown input or parser can never throw out of a React render.
import { parseMarkdown, parseMarkdownStreaming, createStreamingMarkdownParser } from './pipeline.js'
import {
  classifyLinkPath,
  isHttpUrl,
  parseFileLink,
  renderLinkIconFallback,
  renderTree,
  resolveLocalPath,
  resolveMarkdownImageUrl,
} from './render.js'
import { currentTheme, normalizeLanguage } from './highlight.js'
import { extractDisplayMathBlock, renderMathNode, renderTextWithMath } from './math.js'
import {
  CODE_CHAR_WIDTH,
  CODE_MAX_LINE,
  CODE_OVERSCAN,
  CODE_PAD_X,
  CODE_ROW,
  CODE_WIDE_CHAR_WIDTH,
  buildVirtualCodeLayout,
  captureScrollAnchor,
  computeVisibleRange,
  displayColumns,
  maxWrapDisplayChars,
  rebuildVirtualCodeOffsets,
  resolveAnchorScrollTop,
  splitVirtualLines,
} from './virtual-code-layout.js'

const MARKDOWN_CACHE_LIMIT = 24
const MARKDOWN_CACHE_MAX_TEXT = 128 * 1024
const CODE_TOOLBAR_LABELS = Object.freeze({
  codeLabel: '代码块',
  wrapLabel: '自动换行',
  unwrapLabel: '取消自动换行',
})
const IMAGE_LIGHTBOX_LABELS = Object.freeze({
  dialog: '查看原图',
  close: '关闭预览',
})

export function createMarkdownView(deps) {
  const h = deps.h
  const React = deps.React
  const uiPrimitives = deps.uiPrimitives && typeof deps.uiPrimitives === 'object' ? deps.uiPrimitives : null
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const highlighter = deps.highlighter
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}

  const classifyLinkPathFn =
    uiPrimitives && typeof uiPrimitives.classifyLinkPath === 'function'
      ? uiPrimitives.classifyLinkPath
      : classifyLinkPath

  function renderLinkIcon(spec) {
    const kind = (spec && spec.kind) || 'other'
    const href = spec && spec.href ? spec.href : undefined
    if (uiPrimitives && typeof uiPrimitives.LinkIconMedium === 'function') {
      return h(uiPrimitives.LinkIconMedium, { kind, href, className: 'fm-ai-link-icon' })
    }
    return renderLinkIconFallback(h, kind, 14)
  }

  function renderNativeIcon(exportName, fallbackGlyph, size = 14) {
    if (uiPrimitives && typeof uiPrimitives[exportName] === 'function') {
      return h(uiPrimitives[exportName], { size })
    }
    return h(
      'svg',
      { width: size, height: size, 'data-icon': fallbackGlyph, 'aria-hidden': 'true' },
      h('use', { href: '#' + fallbackGlyph }),
    )
  }

  /**
   * Native-aligned Markdown image: displays HTTP(S) URLs and local workspace
   * paths (via Host `api/file?path=...`, falling back to `preview` RPC base64),
   * and opens native `uiPrimitives.ImageLightbox` on click.
   */
  function MarkdownImage(props) {
    const url = String(props.url || '')
    const alt = String(props.alt || '')
    const cwd = String(props.cwd || '')
    const initialSrc = resolveMarkdownImageUrl(url, cwd)
    const [src, setSrc] = React.useState(initialSrc)
    const [failed, setFailed] = React.useState(false)
    const [fallbackTried, setFallbackTried] = React.useState(false)
    const [lightboxOpen, setLightboxOpen] = React.useState(false)

    React.useEffect(() => {
      const resolved = resolveMarkdownImageUrl(url, cwd)
      setSrc(resolved)
      setFailed(false)
      setFallbackTried(false)
      if (!resolved && rpc) {
        const file = parseFileLink(url)
        if (file && file.path) {
          let alive = true
          setFallbackTried(true)
          rpc('preview', { path: resolveLocalPath(cwd, file.path) })
            .then((value) => {
              if (!alive) return
              if (value && value.kind === 'image' && value.bytes) {
                setSrc('data:' + (value.mime || 'image/png') + ';base64,' + value.bytes)
                setFailed(false)
              } else {
                setFailed(true)
              }
            })
            .catch(() => {
              if (alive) setFailed(true)
            })
          return () => {
            alive = false
          }
        }
      }
      return undefined
    }, [url, cwd])

    const tryRpcPreview = () => {
      if (fallbackTried || !rpc) {
        setFailed(true)
        return
      }
      const file = parseFileLink(url)
      if (!file || !file.path) {
        setFailed(true)
        return
      }
      const absPath = resolveLocalPath(cwd, file.path)
      setFallbackTried(true)
      rpc('preview', { path: absPath })
        .then((value) => {
          if (value && value.kind === 'image' && value.bytes) {
            setSrc('data:' + (value.mime || 'image/png') + ';base64,' + value.bytes)
            setFailed(false)
          } else {
            setFailed(true)
          }
        })
        .catch(() => setFailed(true))
    }

    if (!src || failed) {
      return h('span', { className: 'fm-ai-md-img-alt' }, alt || url || '图片')
    }

    const localImageLink = parseFileLink(url)
    const localImagePath = localImageLink && localImageLink.path ? resolveLocalPath(cwd, localImageLink.path) : ''
    const imgEl = h('img', {
      className: 'fm-ai-md-img',
      'data-fm-context-image': '1',
      'data-fm-image-kind': 'markdown',
      'data-fm-image-path': localImagePath || undefined,
      'data-fm-image-name': alt || undefined,
      src,
      alt,
      loading: 'lazy',
      decoding: 'async',
      referrerPolicy: 'no-referrer',
      onError: tryRpcPreview,
    })

    const stopLightboxBubble = (event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
    }
    const lightboxNode =
      lightboxOpen && uiPrimitives && typeof uiPrimitives.ImageLightbox === 'function'
        ? h(uiPrimitives.ImageLightbox, {
            src,
            alt: alt || '图片',
            labels: IMAGE_LIGHTBOX_LABELS,
            onClose: () => setLightboxOpen(false),
          })
        : lightboxOpen
          ? h(
              'div',
              {
                className: 'fm-ai-lightbox-backdrop',
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': IMAGE_LIGHTBOX_LABELS.dialog,
                onPointerDown: stopLightboxBubble,
                onMouseDown: (event) => {
                  stopLightboxBubble(event)
                  if (event && event.target === event.currentTarget) setLightboxOpen(false)
                },
                onClick: stopLightboxBubble,
              },
              h('img', {
                className: 'fm-ai-lightbox-img',
                src,
                alt: alt || '图片',
                onPointerDown: stopLightboxBubble,
                onMouseDown: stopLightboxBubble,
                onClick: stopLightboxBubble,
              }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-ai-lightbox-close',
                  'aria-label': IMAGE_LIGHTBOX_LABELS.close,
                  onPointerDown: stopLightboxBubble,
                  onMouseDown: stopLightboxBubble,
                  onClick: (event) => {
                    stopLightboxBubble(event)
                    setLightboxOpen(false)
                  },
                },
                '×',
              ),
            )
          : null
    const lightbox = lightboxNode
      ? h(
          'span',
          {
            style: { display: 'contents' },
            onPointerDown: stopLightboxBubble,
            onMouseDown: stopLightboxBubble,
            onClick: stopLightboxBubble,
            onDoubleClick: stopLightboxBubble,
            onContextMenu: stopLightboxBubble,
          },
          lightboxNode,
        )
      : null

    return h(
      React.Fragment || 'span',
      null,
      h(
        'button',
        {
          type: 'button',
          className: 'fm-ai-md-img-btn',
          title: '点击查看大图',
          'aria-label': alt ? '查看原图: ' + alt : '查看原图',
          onClick: () => setLightboxOpen(true),
        },
        imgEl,
      ),
      lightbox,
    )
  }
  // The app supplies the system-clipboard path (browser + DOM + Host
  // fallback); keep a local browser-only implementation for isolated tests.
  const writeClipboard = typeof deps.copyText === 'function' ? deps.copyText : copyText
  // Production call sites use the pipeline parsers. The optional seams let the
  // Node smoke test count block parses and force a parser failure without a DOM.
  const parseBlock = typeof deps.parseMarkdownBlock === 'function' ? deps.parseMarkdownBlock : parseMarkdown
  const parseStateless =
    typeof deps.parseMarkdownStreaming === 'function' ? deps.parseMarkdownStreaming : parseMarkdownStreaming
  const configuredLimit = Number(deps.markdownCacheLimit)
  const cacheLimit =
    Number.isFinite(configuredLimit) && configuredLimit >= 1 ? Math.floor(configuredLimit) : MARKDOWN_CACHE_LIMIT

  // State is per view instance (never module scope): a remounted or disposed
  // view starts clean and tests can create isolated caches.
  const streams = new Map()
  let clock = 0
  let autoSeq = 0
  let disposed = false

  function streamKey(identity) {
    if (identity == null) return ''
    if (typeof identity === 'string') return identity
    if (typeof identity !== 'object') return ''
    const sessionId = identity.sessionId == null ? '' : String(identity.sessionId)
    const messageId =
      identity.messageId != null
        ? String(identity.messageId)
        : identity.messageKey != null
          ? String(identity.messageKey)
          : ''
    const blockIndex =
      identity.blockIndex != null ? String(identity.blockIndex) : identity.index != null ? String(identity.index) : ''
    if (!sessionId && !messageId) return ''
    return sessionId + '\u0000' + messageId + '\u0000' + blockIndex
  }

  function sessionOf(identity) {
    if (!identity || typeof identity !== 'object' || identity.sessionId == null) return ''
    return String(identity.sessionId)
  }

  function newEntry(key, identity, auto) {
    return {
      key,
      auto,
      sessionId: sessionOf(identity),
      parser: createStreamingMarkdownParser({ parse: parseBlock }),
      text: '',
      open: false,
      resyncs: 0,
      lastUsed: 0,
    }
  }

  /** LRU match for callers that cannot pass an identity (preview, old rows). */
  function autoEntryFor(source) {
    let prefix = null
    for (const entry of streams.values()) {
      if (!entry.auto) continue
      if (entry.text === source) return entry
      if (
        entry.text.length < source.length &&
        source.startsWith(entry.text) &&
        entry.text.length > (prefix ? prefix.text.length : -1)
      ) {
        prefix = entry
      }
    }
    return prefix
  }

  function trimStreams() {
    while (streams.size > cacheLimit) {
      let oldestKey = null
      let oldestClock = Infinity
      for (const [key, entry] of streams) {
        if (entry.lastUsed < oldestClock) {
          oldestClock = entry.lastUsed
          oldestKey = key
        }
      }
      if (oldestKey == null) return
      streams.delete(oldestKey)
    }
  }

  function forgetSession(sessionId) {
    if (!sessionId) return
    for (const [key, entry] of Array.from(streams)) {
      if (entry.sessionId === sessionId) streams.delete(key)
    }
  }

  /**
   * Find or create the parser for this stream. A stream whose new text is not
   * an extension of the old text was replaced (snapshot resync, edited message,
   * message row reused for new content): reset before parsing so no completed
   * block from the previous revision can survive.
   */
  function acquireEntry(source, identity) {
    const key = streamKey(identity)
    let entry = key ? streams.get(key) : autoEntryFor(source)
    if (!entry) {
      entry = newEntry(key || '\u0001auto:' + (autoSeq += 1), identity, !key)
      entry.text = source
      streams.set(entry.key, entry)
    } else if (entry.text !== source) {
      if (!source.startsWith(entry.text) || source.length < entry.text.length) {
        entry.parser.reset()
        entry.resyncs += 1
        trace('markdown-cache-resync', { key: entry.key, from: entry.text.length, to: source.length })
      }
      entry.text = source
    }
    entry.lastUsed = clock += 1
    trimStreams()
    return entry
  }

  function codeBlockOption(openFence, identity) {
    const extra = identity && typeof identity === 'object' ? identity : {}
    const cwd = typeof extra.cwd === 'string' ? extra.cwd : ''
    return {
      openFence: openFence || null,
      cwd,
      renderLinkIcon,
      classifyLinkPath: classifyLinkPathFn,
      onOpenFile: typeof extra.onOpenFile === 'function' ? extra.onOpenFile : null,
      onAnchor: typeof extra.onAnchor === 'function' ? extra.onAnchor : null,
      resolveFileMention: typeof extra.resolveFileMention === 'function' ? extra.resolveFileMention : null,
      renderImage: ({ key, url, alt }) => h(MarkdownImage, { key, url, alt, cwd }),
      codeBlock: ({ key, lang, code, openFence: fence }) =>
        h(CodeBlock, {
          key,
          lang,
          code,
          openFence: fence || null,
          className: 'fm-ai-code-wrap',
        }),
    }
  }

  function renderStateless(source, streaming, identity) {
    try {
      const parsed = parseStateless(source)
      return renderTree(parsed.tree, h, codeBlockOption(streaming ? parsed.fence : null, identity))
    } catch (error) {
      trace('markdown-cache-fallback', {
        stage: 'stateless',
        message: String((error && error.message) || error),
      })
      try {
        return renderMarkdownLegacy(source, identity)
      } catch (legacyError) {
        return []
      }
    }
  }

  function renderMarkdown(text, identity) {
    const source = text == null ? '' : String(text)
    if (!source) return []
    // Only the live tail can still be streaming; committed rows pass no flag,
    // so a settled message that happens to end with an unclosed fence is still
    // rendered as a normal code block (CommonMark semantics) with no
    // "generating" placeholder.
    const streaming = Boolean(identity && typeof identity === 'object' && identity.streaming === true)
    if (disposed || source.length > MARKDOWN_CACHE_MAX_TEXT) return renderStateless(source, streaming, identity)
    let entry = null
    try {
      entry = acquireEntry(source, identity)
    } catch (error) {
      trace('markdown-cache-fallback', {
        stage: 'cache',
        key: streamKey(identity),
        message: String((error && error.message) || error),
      })
    }
    if (!entry) return renderStateless(source, streaming, identity)
    try {
      const parsed = entry.parser.parse(source)
      const stats = parsed.stats || {}
      entry.open = Boolean(stats.blocks > stats.completedBlocks)
      const nodes = renderTree(parsed.tree, h, codeBlockOption(streaming ? parsed.fence : null, identity))
      trace('markdown-cache', {
        key: entry.key,
        blocks: stats.blocks || 0,
        completed: stats.completedBlocks || 0,
        reused: stats.reusedBlocks || 0,
        parsed: stats.parsedBlocks || 0,
        open: entry.open,
        fence: parsed.fence ? parsed.fence.marker.repeat(parsed.fence.length) : '',
      })
      return nodes
    } catch (error) {
      // The stream parser is unusable for this text: drop its cache and render
      // the same snapshot through the stateless pipeline.
      streams.delete(entry.key)
      trace('markdown-cache-fallback', {
        stage: 'cache',
        key: entry.key,
        message: String((error && error.message) || error),
      })
      return renderStateless(source, streaming, identity)
    }
  }

  /**
   * Drop cached streams. With `sessionId`, only that session's streams are
   * dropped (call this on a session switch); without it, every stream is
   * dropped (snapshot resync, view teardown, tests).
   */
  function resetMarkdownCache(sessionId) {
    if (sessionId == null || sessionId === '') {
      streams.clear()
      return
    }
    forgetSession(String(sessionId))
  }

  /** Final teardown: release every tree and stop caching for this view. */
  function dispose() {
    streams.clear()
    disposed = true
  }

  function markdownCacheStats() {
    const sessions = {}
    for (const entry of streams.values()) {
      const id = entry.sessionId || 'auto'
      sessions[id] = (sessions[id] || 0) + 1
    }
    return {
      entries: streams.size,
      limit: cacheLimit,
      disposed,
      sessions,
    }
  }
  function parseInline(text, identity) {
    const source = String(text || '')
    const extra = identity && typeof identity === 'object' ? identity : {}
    const onOpenFile = typeof extra.onOpenFile === 'function' ? extra.onOpenFile : null
    const nodes = []
    const pattern =
      /(`[^`]+`|\$\$[^$\n]+\$\$|\$(?!\s)[^$\n]+(?<!\s)\$(?![0-9])|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*|_[^_\n]+_|\[[^\]]+\]\([^)]+\))/g
    let last = 0
    let match = pattern.exec(source)
    let seq = 0
    while (match !== null) {
      if (match.index > last) {
        const plain = renderTextWithMath(h, source.slice(last, match.index), 'im' + (seq += 1))
        if (Array.isArray(plain)) nodes.push(...plain)
        else nodes.push(plain)
      }
      const token = match[0]
      const key = 'i' + (seq += 1)
      if (token.charAt(0) === '`') {
        nodes.push(h('code', { key, className: 'fm-ai-inline-code' }, token.slice(1, -1)))
      } else if (token.startsWith('$$') && token.endsWith('$$')) {
        nodes.push(renderMathNode(h, token.slice(2, -2), { displayMode: true, key }))
      } else if (token.startsWith('$') && token.endsWith('$')) {
        nodes.push(renderMathNode(h, token.slice(1, -1), { displayMode: false, key }))
      } else if (token.slice(0, 2) === '**') {
        nodes.push(h('strong', { key }, renderTextWithMath(h, token.slice(2, -2), key + 'm')))
      } else if (token.slice(0, 2) === '~~') {
        nodes.push(h('del', { key }, renderTextWithMath(h, token.slice(2, -2), key + 'm')))
      } else if (token.charAt(0) === '*' || token.charAt(0) === '_') {
        nodes.push(h('em', { key }, renderTextWithMath(h, token.slice(1, -1), key + 'm')))
      } else {
        const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
        if (!link) {
          nodes.push(token)
        } else {
          const url = link[2]
          const fileLink = parseFileLink(url)
          if (fileLink) {
            nodes.push(
              h(
                'a',
                {
                  key,
                  className: 'fm-ai-link fm-ai-file-link',
                  href: url,
                  title: fileLink.path,
                  onClick: (event) => {
                    if (onOpenFile) {
                      event.preventDefault()
                      onOpenFile(fileLink.path, fileLink.line)
                    }
                  },
                },
                renderLinkIcon({ kind: classifyLinkPathFn(fileLink.path) }),
                link[1],
              ),
            )
          } else {
            nodes.push(
              h(
                'a',
                { key, className: 'fm-ai-link', href: url, target: '_blank', rel: 'noopener noreferrer' },
                isHttpUrl(url) ? renderLinkIcon({ kind: 'url', href: url }) : null,
                link[1],
              ),
            )
          }
        }
      }
      last = match.index + token.length
      match = pattern.exec(source)
    }
    if (last < source.length) {
      const tail = renderTextWithMath(h, source.slice(last), 'im' + (seq += 1))
      if (Array.isArray(tail)) nodes.push(...tail)
      else nodes.push(tail)
    }
    return nodes
  }

  const MD_START = /^(```|#{1,6}\s|\s*[-*+]\s|\s*\d+\.\s|\s*>|\s*(---|\*\*\*)\s*$)/

  /** Small CommonMark subset used only when both mdast parsers fail. */
  function renderMarkdownLegacy(text, identity) {
    const inline = (value) => parseInline(value, identity)
    const lines = String(text || '')
      .replace(/\r\n/g, '\n')
      .split('\n')
    const blocks = []
    let index = 0
    let seq = 0
    const nextKey = () => 'm' + (seq += 1)

    while (index < lines.length) {
      const line = lines[index]

      if (line.slice(0, 3) === '```') {
        const lang = line.slice(3).trim()
        const code = []
        index += 1
        while (index < lines.length && lines[index].slice(0, 3) !== '```') {
          code.push(lines[index])
          index += 1
        }
        index += 1
        blocks.push(h(CodeBlock, { key: nextKey(), lang, code: code.join('\n'), className: 'fm-ai-code-wrap' }))
        continue
      }

      // GFM table: a pipe row followed by a delimiter row.
      if (
        line.indexOf('|') >= 0 &&
        index + 1 < lines.length &&
        /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[index + 1])
      ) {
        const splitRow = (row) =>
          row
            .replace(/^\s*\|/, '')
            .replace(/\|\s*$/, '')
            .split('|')
            .map((cell) => cell.trim())
        const header = splitRow(line)
        const aligns = splitRow(lines[index + 1]).map((cell) => {
          const left = cell.charAt(0) === ':'
          const right = cell.charAt(cell.length - 1) === ':'
          return left && right ? 'center' : right ? 'right' : 'left'
        })
        index += 2
        const bodyRows = []
        while (index < lines.length && lines[index].trim() !== '' && lines[index].indexOf('|') >= 0) {
          bodyRows.push(splitRow(lines[index]))
          index += 1
        }
        blocks.push(
          h(
            'div',
            { key: nextKey(), className: 'fm-ai-table-wrap' },
            h(
              'table',
              { className: 'fm-ai-table' },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  header.map((cell, cellIndex) =>
                    h(
                      'th',
                      {
                        key: 'th' + cellIndex,
                        style: { textAlign: aligns[cellIndex] || 'left' },
                      },
                      inline(cell),
                    ),
                  ),
                ),
              ),
              h(
                'tbody',
                null,
                bodyRows.map((cells, rowIndex) =>
                  h(
                    'tr',
                    { key: 'tr' + rowIndex },
                    cells.map((cell, cellIndex) =>
                      h(
                        'td',
                        {
                          key: 'td' + cellIndex,
                          style: { textAlign: aligns[cellIndex] || 'left' },
                        },
                        inline(cell),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
        continue
      }

      const heading = /^(#{1,6})\s+(.*)$/.exec(line)
      if (heading) {
        const level = Math.min(3, heading[1].length)
        blocks.push(h('div', { key: nextKey(), className: 'fm-ai-h fm-ai-h' + level }, inline(heading[2])))
        index += 1
        continue
      }

      if (/^\s*([-*+])\s+/.test(line)) {
        const items = []
        while (index < lines.length && /^\s*([-*+])\s+/.test(lines[index])) {
          const raw = lines[index].replace(/^\s*[-*+]\s+/, '')
          const task = /^\[( |x|X)\]\s+(.*)$/.exec(raw)
          items.push(
            h(
              'li',
              { key: nextKey(), className: task ? 'fm-ai-task' : undefined },
              task ? (task[1].toLowerCase() === 'x' ? '☑ ' : '☐ ') : null,
              inline(task ? task[2] : raw),
            ),
          )
          index += 1
        }
        blocks.push(h('ul', { key: nextKey(), className: 'fm-ai-list' }, items))
        continue
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        const items = []
        while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index])) {
          items.push(h('li', { key: nextKey() }, inline(lines[index].replace(/^\s*\d+\.\s+/, ''))))
          index += 1
        }
        blocks.push(h('ol', { key: nextKey(), className: 'fm-ai-list' }, items))
        continue
      }

      if (/^\s*>\s?/.test(line)) {
        const quote = []
        while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
          quote.push(lines[index].replace(/^\s*>\s?/, ''))
          index += 1
        }
        blocks.push(h('blockquote', { key: nextKey(), className: 'fm-ai-quote' }, inline(quote.join('\n'))))
        continue
      }

      if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
        blocks.push(h('hr', { key: nextKey(), className: 'fm-ai-rule' }))
        index += 1
        continue
      }

      if (line.trim() === '') {
        index += 1
        continue
      }

      const para = []
      while (index < lines.length && lines[index].trim() !== '' && !MD_START.test(lines[index])) {
        para.push(lines[index])
        index += 1
      }
      if (para.length === 0) {
        para.push(line)
        index += 1
      }
      const joinedPara = para.join('\n')
      const displayTex = extractDisplayMathBlock(joinedPara)
      if (displayTex) {
        blocks.push(renderMathNode(h, displayTex, { displayMode: true, key: nextKey() }))
      } else {
        blocks.push(h('p', { key: nextKey(), className: 'fm-ai-p' }, inline(joinedPara)))
      }
    }

    return blocks
  }

  function copyText(text) {
    const value = String(text || '')
    if (!value) return Promise.resolve(false)
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(value).then(
          () => true,
          () => false,
        )
      }
    } catch (error) {
      /* Fall through to the legacy path. */
    }
    return Promise.resolve(false)
  }

  const CODE_KEYWORDS = (
    'const let var function return if else for while do switch case break continue ' +
    'new class extends async await import export from this true false null undefined ' +
    'typeof instanceof throw try catch finally delete void yield interface type enum ' +
    'implements public private protected static readonly package func struct go defer ' +
    'chan map range match impl fn mut use mod pub def elif except global nonlocal pass ' +
    'raise with as in is lambda not and or None True False nil int string bool char ' +
    'float double long short unsigned'
  ).split(/\s+/)

  const CODE_TOKEN_SLASH =
    /(\/\/[^\n]*|\/\*[^\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b([A-Za-z_$][\w$]*)\b/g
  const CODE_TOKEN_HASH =
    /(#[^\n]*|\/\/[^\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b([A-Za-z_$][\w$]*)\b/g
  const HASH_COMMENT_LANGS = [
    'python',
    'py',
    'powershell',
    'ps1',
    'pwsh',
    'yaml',
    'yml',
    'ini',
    'bash',
    'sh',
    'shell',
    'ruby',
    'perl',
  ]

  function escapeCodeHtml(text) {
    return String(text).replace(/[&<>]/g, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'))
  }

  function injectDataLinesIntoShikiHtml(rawHtml, lineOffset = 1, highlightRange = null) {
    const startOffset = Math.max(1, Math.round(Number(lineOffset) || 1))
    const hitStart = highlightRange && Number.isFinite(Number(highlightRange.start)) ? Number(highlightRange.start) : 0
    const hitEnd =
      highlightRange && Number.isFinite(Number(highlightRange.end))
        ? Math.max(hitStart, Number(highlightRange.end))
        : hitStart
    let idx = 0
    return String(rawHtml || '').replace(/<span class="line([^"]*)"/g, (match, extra) => {
      const lineNo = startOffset + idx
      idx += 1
      const isHit = hitStart > 0 && lineNo >= hitStart && lineNo <= hitEnd
      return `<span class="line${extra || ''}${isHit ? ' is-upstream-line-hit' : ''}" data-line="${lineNo}"`
    })
  }

  /**
   * Fast, synchronous, line-local highlighting for virtual rows. It cannot track
   * multi-line grammar state like shiki, but it runs instantly while scrolling and
   * keeps huge files coloured. Shiki remains the renderer for normal-size blocks.
   */
  function quickLineHtml(line, lang) {
    const pattern = HASH_COMMENT_LANGS.indexOf(normalizeLanguage(lang)) >= 0 ? CODE_TOKEN_HASH : CODE_TOKEN_SLASH
    pattern.lastIndex = 0
    let out = ''
    let last = 0
    let match = pattern.exec(line)
    while (match !== null) {
      if (match.index > last) out += escapeCodeHtml(line.slice(last, match.index))
      if (match[1]) out += '<span class="fm-tok-com">' + escapeCodeHtml(match[1]) + '</span>'
      else if (match[2]) out += '<span class="fm-tok-str">' + escapeCodeHtml(match[2]) + '</span>'
      else if (match[3]) out += '<span class="fm-tok-num">' + escapeCodeHtml(match[3]) + '</span>'
      else if (match[4] && CODE_KEYWORDS.indexOf(match[4]) >= 0)
        out += '<span class="fm-tok-kw">' + escapeCodeHtml(match[4]) + '</span>'
      else out += escapeCodeHtml(match[0])
      last = pattern.lastIndex
      match = pattern.exec(line)
    }
    if (last < line.length) out += escapeCodeHtml(line.slice(last))
    return out
  }

  function readBoxMetrics(box, canvasRef) {
    const rawWidth = box && Number.isFinite(box.clientWidth) ? box.clientWidth : 0
    const measured = rawWidth > 0
    const contentWidth = measured ? Math.max(120, Math.round(rawWidth - CODE_PAD_X)) : 780
    let rowHeight = CODE_ROW
    let asciiWidth = CODE_CHAR_WIDTH
    let wideWidth = CODE_WIDE_CHAR_WIDTH
    try {
      if (box && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const style = window.getComputedStyle(box)
        const parsedLine = parseFloat(style && style.lineHeight)
        if (Number.isFinite(parsedLine) && parsedLine >= 12 && parsedLine <= 64) {
          rowHeight = Math.round(parsedLine)
        }
        const fontSize = parseFloat(style && style.fontSize)
        if (Number.isFinite(fontSize) && fontSize >= 8 && fontSize <= 48) {
          asciiWidth = Math.max(5, fontSize * 0.6)
          wideWidth = Math.max(asciiWidth * 1.8, fontSize)
        }
        if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
          let ctx = canvasRef.current
          if (!ctx) {
            const canvas = document.createElement('canvas')
            ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
            canvasRef.current = ctx
          }
          if (ctx && typeof ctx.measureText === 'function') {
            ctx.font = [
              (style && style.fontStyle) || 'normal',
              (style && style.fontWeight) || '400',
              (style && style.fontSize) || '11.5px',
              (style && style.fontFamily) || 'monospace',
            ].join(' ')
            const sampleAscii = ctx.measureText('MMMMMMMMMM').width / 10
            const sampleWide = ctx.measureText('中中中中中中中中中中').width / 10
            if (Number.isFinite(sampleAscii) && sampleAscii >= 4 && sampleAscii <= 32) asciiWidth = sampleAscii
            if (Number.isFinite(sampleWide) && sampleWide >= asciiWidth && sampleWide <= 64) wideWidth = sampleWide
          }
        }
      }
    } catch {
      /* Fallback to default metrics in non-DOM test environments. */
    }
    return { contentWidth, asciiWidth, wideWidth, rowHeight, measured }
  }

  /**
   * Virtualized code view for large files. Only the rows intersecting the
   * scrollport are mounted and highlighted synchronously.
   *
   * With wrap enabled, mounted rows render in normal document flow between top
   * and bottom spacers so the browser's own line-breaker governs visual wrapping
   * (never clipping CJK, emoji, word boundaries, or punctuation rules). Real DOM
   * heights are measured on commit and merged back into the cumulative offsets.
   */
  function VirtualCode(props) {
    const useLayout = React && typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect
    const wrap = Boolean(props.wrap)
    const lineOffset = Math.max(1, Math.round(Number(props.lineOffset) || 1))
    const isPlainText = String(props.lang || '').toLowerCase() === 'text'
    const highlightRange =
      props.highlightRange && typeof props.highlightRange === 'object' ? props.highlightRange : null
    const scrollToLine = props.scrollToLine && typeof props.scrollToLine === 'object' ? props.scrollToLine : null
    const lines = React.useMemo(() => splitVirtualLines(props.code), [props.code])
    const maxCols = React.useMemo(
      () =>
        lines.reduce((max, line) => {
          const cols = displayColumns(line.length > CODE_MAX_LINE ? line.slice(0, CODE_MAX_LINE) : line)
          return cols > max ? cols : max
        }, 0),
      [lines],
    )
    const boxRef = React.useRef(null)
    const innerRef = React.useRef(null)
    const canvasRef = React.useRef(null)
    const measuredRef = React.useRef(null)
    if (!measuredRef.current) measuredRef.current = new Map()
    const metricsRef = React.useRef({
      contentWidth: 780,
      asciiWidth: CODE_CHAR_WIDTH,
      wideWidth: CODE_WIDE_CHAR_WIDTH,
      rowHeight: CODE_ROW,
      measured: false,
    })
    const prevFileRef = React.useRef({ lines, wrap })
    const lastJumpKeyRef = React.useRef('')

    const [layout, setLayout] = React.useState(() =>
      buildVirtualCodeLayout(lines, Object.assign({ wrap }, metricsRef.current)),
    )
    const [range, setRange] = React.useState(() => ({ start: 0, end: Math.min(lines.length, 60) }))
    const activeLayout =
      layout && layout.lines === lines && layout.wrap === wrap
        ? layout
        : buildVirtualCodeLayout(lines, Object.assign({ wrap }, metricsRef.current))
    const layoutRef = React.useRef(activeLayout)
    layoutRef.current = activeLayout

    const computeRangeFromBox = React.useCallback((activeOffsets, lineCount) => {
      const box = boxRef.current
      if (!box) {
        setRange((prev) => {
          const nextEnd = Math.min(lineCount, 60)
          return prev.start === 0 && prev.end === nextEnd ? prev : { start: 0, end: nextEnd }
        })
        return
      }
      const next = computeVisibleRange({
        offsets: activeOffsets,
        lineCount,
        scrollTop: box.scrollTop,
        viewportHeight: box.clientHeight,
        overscanPx: CODE_OVERSCAN * metricsRef.current.rowHeight,
      })
      setRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next))
    }, [])

    useLayout(() => {
      const box = boxRef.current
      const sameFile = prevFileRef.current.lines === lines
      const wrapToggled = sameFile && prevFileRef.current.wrap !== wrap
      const anchor =
        wrapToggled && box && box.scrollTop > 0 ? captureScrollAnchor(layoutRef.current.offsets, box.scrollTop) : null
      prevFileRef.current = { lines, wrap }

      measuredRef.current.clear()
      const nextMetrics = readBoxMetrics(box, canvasRef)
      metricsRef.current = nextMetrics
      const nextLayout = buildVirtualCodeLayout(lines, Object.assign({ wrap }, nextMetrics))
      layoutRef.current = nextLayout
      if (anchor && box) {
        box.scrollTop = resolveAnchorScrollTop(nextLayout.offsets, anchor)
      }
      setLayout(nextLayout)
      computeRangeFromBox(nextLayout.offsets, lines.length)

      if (typeof ResizeObserver !== 'function' || !box) return undefined
      // Wrapped layout depends on the available width. Coalesce multiple resize
      // callbacks into one rebuild per animation frame so dragging the preview
      // border stays responsive while keeping the reading anchor stable.
      let frame = 0
      let scheduled = false
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0)
      const cancelRaf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout
      const observer = new ResizeObserver(() => {
        if (scheduled) return
        scheduled = true
        frame = raf(() => {
          scheduled = false
          frame = 0
          const curBox = boxRef.current
          if (!curBox) return
          const resized = readBoxMetrics(curBox, canvasRef)
          const becameVisible = !metricsRef.current.measured && resized.measured
          const widthChanged = becameVisible || Math.abs(resized.contentWidth - metricsRef.current.contentWidth) >= 1
          const lineChanged = Math.abs(resized.rowHeight - metricsRef.current.rowHeight) >= 0.5
          if (wrap && (widthChanged || lineChanged)) {
            const resizeAnchor =
              curBox.scrollTop > 0 ? captureScrollAnchor(layoutRef.current.offsets, curBox.scrollTop) : null
            metricsRef.current = resized
            measuredRef.current.clear()
            const rebuilt = buildVirtualCodeLayout(lines, Object.assign({ wrap }, resized))
            layoutRef.current = rebuilt
            if (resizeAnchor) {
              curBox.scrollTop = resolveAnchorScrollTop(rebuilt.offsets, resizeAnchor)
            }
            setLayout(rebuilt)
            computeRangeFromBox(rebuilt.offsets, lines.length)
          } else {
            computeRangeFromBox(layoutRef.current.offsets, lines.length)
          }
        })
      })
      observer.observe(box)
      return () => {
        observer.disconnect()
        if (scheduled && frame) cancelRaf(frame)
        scheduled = false
      }
    }, [lines, wrap, computeRangeFromBox])

    useLayout(() => {
      if (!wrap) return
      if (layoutRef.current !== activeLayout) return
      const box = boxRef.current
      const inner = innerRef.current
      if (!box || !inner || typeof inner.querySelectorAll !== 'function') return
      const rowNodes = inner.querySelectorAll('[data-vrow-idx]')
      if (!rowNodes || rowNodes.length === 0) return

      const measured = measuredRef.current
      let changed = false
      let scrollAdjust = 0
      for (const node of rowNodes) {
        if (!node || typeof node.getAttribute !== 'function') continue
        const idx = Number(node.getAttribute('data-vrow-idx'))
        if (!Number.isInteger(idx) || idx < 0 || idx >= lines.length) continue
        const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
        const rawH =
          rect && Number.isFinite(rect.height) && rect.height > 0 ? rect.height : Number(node.offsetHeight) || 0
        if (rawH <= 0) continue
        const measuredH = Math.max(activeLayout.rowHeight, Math.round(rawH))
        const prevH = activeLayout.offsets[idx + 1] - activeLayout.offsets[idx]
        if (Math.abs(measuredH - prevH) >= 1) {
          measured.set(idx, measuredH)
          changed = true
          if (box.scrollTop > 0 && activeLayout.offsets[idx + 1] <= box.scrollTop) {
            scrollAdjust += measuredH - prevH
          }
        }
      }
      if (!changed) return

      const updated = rebuildVirtualCodeOffsets(activeLayout, measured)
      if (scrollAdjust !== 0 && box.scrollTop > 0) {
        box.scrollTop = Math.max(0, box.scrollTop + scrollAdjust)
      }
      layoutRef.current = updated
      setLayout(updated)
      computeRangeFromBox(updated.offsets, lines.length)
    }, [wrap, range.start, range.end, layout, lines.length, computeRangeFromBox])

    React.useEffect(() => {
      const box = boxRef.current
      if (!box) return undefined
      let frame = 0
      let scheduled = false
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0)
      const cancelRaf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout
      const onScroll = () => {
        if (scheduled) return
        scheduled = true
        frame = raf(() => {
          scheduled = false
          frame = 0
          computeRangeFromBox(layoutRef.current.offsets, lines.length)
        })
      }
      box.addEventListener('scroll', onScroll, { passive: true })
      return () => {
        box.removeEventListener('scroll', onScroll)
        if (scheduled && frame) cancelRaf(frame)
        scheduled = false
      }
    }, [lines.length, computeRangeFromBox])

    const targetLineNum =
      scrollToLine && Number.isFinite(Number(scrollToLine.lineStart)) && Number(scrollToLine.lineStart) > 0
        ? Math.round(Number(scrollToLine.lineStart))
        : 0
    const jumpKey = targetLineNum ? `${targetLineNum}:${scrollToLine.nonce || 0}:${lineOffset}:${lines.length}` : ''

    useLayout(() => {
      if (!jumpKey) {
        lastJumpKeyRef.current = ''
        return
      }
      if (lastJumpKeyRef.current === jumpKey) return
      const box = boxRef.current
      const offsets = layoutRef.current.offsets
      if (!box || !Array.isArray(offsets) || offsets.length <= 1) return
      lastJumpKeyRef.current = jumpKey
      const targetIdx = Math.max(0, Math.min(lines.length - 1, targetLineNum - lineOffset))
      const targetTop = offsets[targetIdx] || 0
      const half = Math.floor((box.clientHeight || 320) / 2)
      box.scrollTop = Math.max(0, targetTop - half)
      computeRangeFromBox(offsets, lines.length)
    }, [jumpKey, targetLineNum, lineOffset, lines.length, computeRangeFromBox])

    const hitStart = highlightRange && Number.isFinite(Number(highlightRange.start)) ? Number(highlightRange.start) : 0
    const hitEnd =
      highlightRange && Number.isFinite(Number(highlightRange.end))
        ? Math.max(hitStart, Number(highlightRange.end))
        : hitStart

    const renderStart = Math.max(0, Math.min(range.start, lines.length))
    const renderEnd = Math.max(renderStart, Math.min(range.end, lines.length))
    const maxChars = wrap ? maxWrapDisplayChars(activeLayout.cols) : CODE_MAX_LINE

    const rows = []
    for (let index = renderStart; index < renderEnd; index += 1) {
      const raw = lines[index] || ''
      const line = raw.length > maxChars ? raw.slice(0, maxChars) + ' …' : raw
      const top = activeLayout.offsets[index] || 0
      const height = Math.max(activeLayout.rowHeight, (activeLayout.offsets[index + 1] || top) - top)
      const absLine = lineOffset + index
      const isHit = hitStart > 0 && absLine >= hitStart && absLine <= hitEnd
      rows.push(
        h(
          'div',
          {
            key: index,
            className:
              'fm-code-virtual-row' +
              (wrap ? ' fm-code-virtual-row-wrap' : '') +
              (isHit ? ' is-upstream-line-hit' : ''),
            'data-line': String(absLine),
            'data-vrow-idx': wrap ? String(index) : undefined,
            style: wrap ? undefined : { top: top + 'px', height: height + 'px' },
            title: raw.length > maxChars ? '长行已截断显示，复制仍为完整内容' : undefined,
          },
          isPlainText
            ? h('span', null, line)
            : h('span', { dangerouslySetInnerHTML: { __html: quickLineHtml(line, props.lang) } }),
        ),
      )
    }

    const topSpacer = wrap ? activeLayout.offsets[renderStart] || 0 : 0
    const bottomSpacer = wrap
      ? Math.max(0, (activeLayout.offsets[lines.length] || 0) - (activeLayout.offsets[renderEnd] || 0))
      : 0

    return h(
      'div',
      { className: 'fm-code-virtual', ref: boxRef },
      h(
        'div',
        {
          ref: innerRef,
          className: 'fm-code-virtual-inner' + (wrap ? ' fm-code-virtual-inner-wrap' : ''),
          style: wrap
            ? undefined
            : {
                height: activeLayout.total + 'px',
                width: Math.ceil(Math.max(1, maxCols) * activeLayout.asciiWidth) + CODE_PAD_X + 'px',
              },
        },
        wrap
          ? [
              h('div', {
                key: '__top',
                className: 'fm-code-virtual-spacer',
                style: { height: topSpacer + 'px' },
                'aria-hidden': 'true',
              }),
              ...rows,
              h('div', {
                key: '__bottom',
                className: 'fm-code-virtual-spacer',
                style: { height: bottomSpacer + 'px' },
                'aria-hidden': 'true',
              }),
            ]
          : rows,
      ),
    )
  }

  function isLightDomAppearance() {
    try {
      if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
        const root = document.querySelector('.fm-root[data-fm-appearance]')
        return Boolean(
          root && typeof root.getAttribute === 'function' && root.getAttribute('data-fm-appearance') === 'light',
        )
      }
    } catch {
      /* ignore */
    }
    return false
  }

  function CodeBlock(props) {
    const [copied, setCopied] = React.useState(false)
    const [localWrapped, setLocalWrapped] = React.useState(true)
    const [html, setHtml] = React.useState(null)
    const [lightDom, setLightDom] = React.useState(() => isLightDomAppearance())
    const [shikiTheme, setShikiTheme] = React.useState(() => currentTheme())
    // Large files are shown as plain text: a highlighted version would retain tens
    // of thousands of spans and make compositing/scrolling the window expensive.
    // Colouring a preview is a convenience; staying responsive is not optional.
    const lineOffset = Math.max(1, Math.round(Number(props.lineOffset) || 1))
    const forceVirtual = Boolean(props.forceVirtual)
    const enableLineAttr = Boolean(props.enableLineAttr || lineOffset > 1 || props.scrollToLine || props.highlightRange)
    const heavy = forceVirtual || String(props.code || '').length > 20000
    // Streaming state for the last, still-open fence: the synthetic closing
    // fence keeps the marker out of the rendered text, and until the first code
    // line arrives the body shows a placeholder instead of an empty card.
    const fence = props.openFence && typeof props.openFence === 'object' ? props.openFence : null
    const pendingCode = Boolean(fence && fence.hasBody !== true && !String(props.code || ''))
    // Host `uiPrimitives.CodeBlock` follows DSH Host's own (typically dark) token palette,
    // which yields unreadable pastel-on-light contrast when Pinocchio is in Light appearance.
    // In explicit DOM Light mode, render through our Shiki `github-light` CodeBlock instead.
    const useNative = Boolean(
      !enableLineAttr &&
      !lightDom &&
      uiPrimitives &&
      typeof uiPrimitives.CodeBlock === 'function' &&
      !heavy &&
      !pendingCode,
    )
    const wrapped = props.wrap !== undefined ? Boolean(props.wrap) : localWrapped
    React.useEffect(() => {
      if (heavy || typeof document === 'undefined' || typeof document.querySelector !== 'function') {
        return undefined
      }
      const sync = () => {
        const nextLight = isLightDomAppearance()
        setLightDom((prev) => (prev === nextLight ? prev : nextLight))
        const next = currentTheme()
        setShikiTheme((prev) => (prev === next ? prev : next))
      }
      sync()
      const root = document.querySelector('.fm-root[data-fm-appearance]')
      if (!root || typeof MutationObserver !== 'function') return undefined
      const observer = new MutationObserver(sync)
      observer.observe(root, { attributes: true, attributeFilter: ['data-fm-appearance'] })
      return () => observer.disconnect()
    }, [heavy])

    React.useEffect(() => {
      let alive = true
      if (heavy || useNative) {
        setHtml(null)
        return () => {
          alive = false
        }
      }
      setHtml(null)
      highlighter
        .highlightCode(props.code, props.lang, shikiTheme)
        .then((value) => {
          trace('highlight', {
            lang: props.lang || '',
            ok: Boolean(value),
            length: value ? value.length : 0,
            error: value ? '' : highlighter.lastHighlightError(),
          })
          if (alive && value) setHtml(value)
        })
        .catch((error) => {
          trace('highlight-error', { lang: props.lang || '', message: String((error && error.message) || error) })
        })
      return () => {
        alive = false
      }
    }, [props.code, props.lang, heavy, useNative, shikiTheme])

    if (useNative) {
      return h(uiPrimitives.CodeBlock, {
        code: String(props.code || '') + '\n',
        lang: props.lang || undefined,
        streaming: Boolean(fence),
        copyLabel: '复制',
        copiedLabel: '已复制',
        toolbarLabels: CODE_TOOLBAR_LABELS,
        wrap: props.wrap !== undefined ? Boolean(props.wrap) : undefined,
        className: ['fm-ai-native-code-block', props.className || ''].filter(Boolean).join(' '),
      })
    }

    function onCopy() {
      writeClipboard(props.code).then((done) => {
        if (!done) return
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
    }
    const wrapperProps = {
      className:
        'fm-ai-code-wrap' +
        (heavy ? ' fm-ai-code-virtual-wrap' : '') +
        (props.className ? ' ' + props.className : '') +
        (fence ? ' fm-ai-code-streaming' : ''),
      'data-code-wrap': wrapped ? 'true' : 'false',
    }
    if (fence) {
      wrapperProps['data-open-fence'] = 'true'
      wrapperProps['data-fence-marker'] = fence.marker.repeat(fence.length)
      wrapperProps['data-fence-lang'] = fence.lang || ''
    }
    const wrapTitle = wrapped ? CODE_TOOLBAR_LABELS.unwrapLabel : CODE_TOOLBAR_LABELS.wrapLabel
    return h(
      'div',
      wrapperProps,
      h(
        'div',
        { className: 'fm-ai-code-head' },
        h(
          'span',
          { className: 'fm-ai-code-lang' },
          (props.lang || CODE_TOOLBAR_LABELS.codeLabel) + (heavy ? ' · 大文件' : ''),
        ),
        fence ? h('span', { className: 'fm-ai-code-status' }, '生成中') : null,
        h(
          'div',
          { className: 'fm-ai-code-actions' },
          props.wrap === undefined
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-ai-code-icon-btn',
                  title: wrapTitle,
                  'aria-label': wrapTitle,
                  'aria-pressed': wrapped ? 'true' : 'false',
                  onClick: () => setLocalWrapped((prev) => !prev),
                },
                renderNativeIcon(
                  wrapped ? 'IconNowrapFillRegular' : 'IconWrapFillRegular',
                  wrapped ? 'dsw-icon-nowrap-fill-regular' : 'dsw-icon-wrap-fill-regular',
                  14,
                ),
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'fm-ai-code-icon-btn fm-ai-code-copy',
              title: copied ? '已复制' : '复制',
              'aria-label': copied ? '已复制' : '复制',
              onClick: onCopy,
            },
            renderNativeIcon(
              copied ? 'IconCheckOutlineRegular' : 'IconCopyOutlineRegular',
              copied ? 'dsw-icon-check-outline-regular' : 'dsw-icon-copy-outline-regular',
              14,
            ),
          ),
        ),
      ),
      pendingCode
        ? h('div', { className: 'fm-ai-code-pending', 'aria-hidden': 'true' }, '代码生成中…')
        : heavy
          ? h(VirtualCode, {
              code: props.code,
              lang: props.lang,
              wrap: wrapped,
              lineOffset,
              scrollToLine: props.scrollToLine || null,
              highlightRange: props.highlightRange || null,
            })
          : html
            ? h('div', {
                className: 'fm-ai-code-body',
                dangerouslySetInnerHTML: {
                  __html: injectDataLinesIntoShikiHtml(html, lineOffset, props.highlightRange || null),
                },
              })
            : enableLineAttr
              ? (() => {
                  const rawLines = String(props.code || '').split('\n')
                  const hr =
                    props.highlightRange && typeof props.highlightRange === 'object' ? props.highlightRange : null
                  const hitStart = hr && Number.isFinite(Number(hr.start)) ? Number(hr.start) : 0
                  const hitEnd = hr && Number.isFinite(Number(hr.end)) ? Math.max(hitStart, Number(hr.end)) : hitStart
                  return h(
                    'pre',
                    { className: 'fm-ai-code' },
                    h(
                      'code',
                      null,
                      rawLines.map((ln, idx) => {
                        const absLine = lineOffset + idx
                        const isHit = hitStart > 0 && absLine >= hitStart && absLine <= hitEnd
                        return h(
                          'span',
                          {
                            key: idx,
                            className: 'fm-code-line' + (isHit ? ' is-upstream-line-hit' : ''),
                            'data-line': String(absLine),
                          },
                          idx < rawLines.length - 1 ? ln + '\n' : ln,
                        )
                      }),
                    ),
                  )
                })()
              : h('pre', { className: 'fm-ai-code' }, h('code', null, props.code)),
    )
  }

  /** Friendly title for a tool call; names observed from the live session. */

  /** Added/removed line counts for a file-mutating tool call. */

  /** Aggregate file edits inside one process group, like the host's summary. */

  return {
    renderMarkdown,
    CodeBlock,
    copyText: writeClipboard,
    resetMarkdownCache,
    dispose,
    markdownCacheStats,
  }
}

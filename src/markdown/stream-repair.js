// Streaming Markdown tail repair and completed-block cache.
//
// This module is deliberately pure: no DOM, no React, and no Markdown parser
// dependency. `repairStreamingMarkdown` closes only the final unterminated
// construct (code fence, strong, link, table) so a streaming renderer does not
// flash raw markers. When a fence is open it also returns a `fence` descriptor
// (marker, length, language, whether any code line arrived), which the view
// uses to show a streaming placeholder instead of an empty code card.
// `createMarkdownBlockCache` remembers the parse trees of blocks that ended at
// a blank line and only re-parses the open tail block.
//
// The parse function is injected so pipeline.js can wire micromark in and this
// module stays directly testable in Node.
//
// Boundary model: a block ends at a blank line that is not inside a fenced code
// block and is not followed by a list/indented continuation. Consecutive blocks
// are parsed separately and their root children concatenated. That is correct
// for the common streaming shapes (paragraphs, headings, fences, tables) but a
// link reference definition that spans a blank line is not visible to later
// blocks; such documents should be parsed as one block instead.

const FENCE_START = /^( {0,3})(`{3,}|~{3,})(.*)$/
const FENCE_END = /^( {0,3})(`{3,}|~{3,})[ \t]*$/
const BLANK_LINE = /^[ \t]*$/
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/
const DELIMITER_CELL = /^:?-+:?$/
const PARTIAL_DELIMITER = /^[ \t|:-]+$/

function asText(value) {
  return value == null ? '' : String(value)
}

/**
 * Split text into physical lines, keeping character offsets. `content`
 * excludes the trailing newline (and the `\r` of a CRLF pair) so blank-line
 * tests never see stray carriage returns.
 */
function lineRecords(text) {
  const records = []
  let start = 0
  for (let index = 0; index <= text.length; index += 1) {
    if (index === text.length || text.charCodeAt(index) === 10) {
      let end = index
      if (end > start && text.charCodeAt(end - 1) === 13) end -= 1
      records.push({ start, end, content: text.slice(start, end) })
      start = index + 1
    }
  }
  return records
}

function fenceStart(line) {
  const match = FENCE_START.exec(line)
  if (!match) return null
  const marker = match[2]
  // A backtick fence info string cannot contain another backtick.
  if (marker.charAt(0) === '`' && match[3].indexOf('`') >= 0) return null
  return { char: marker.charAt(0), length: marker.length, info: match[3] }
}

function fenceEnd(line, fence) {
  const match = FENCE_END.exec(line)
  return Boolean(match && match[2].charAt(0) === fence.char && match[2].length >= fence.length)
}

/** First word of a fence info string; the parser stores it as `code.lang`. */
function fenceLanguage(info) {
  return (
    String(info || '')
      .trim()
      .split(/\s+/)[0] || ''
  )
}

/** Track fenced code ranges. `fenced[i]` is true for opener, content and closer. */
function scanFences(lines) {
  const fenced = []
  let open = null
  let openIndex = -1
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (open) {
      fenced.push(true)
      if (fenceEnd(line, open)) open = null
      continue
    }
    const start = fenceStart(line)
    if (start) {
      open = start
      openIndex = index
      fenced.push(true)
      continue
    }
    fenced.push(false)
  }
  return { open, openIndex, fenced }
}

function nextContentRecord(records, from) {
  for (let index = from; index < records.length; index += 1) {
    if (!BLANK_LINE.test(records[index].content)) return records[index]
  }
  return null
}

/**
 * A blank line normally ends a completed block. It does not when the next
 * non-blank line is indented or a list item: those continue the previous block
 * (a loose list, an indented code block, a list item continuation).
 */
function continuesBlock(line) {
  return /^\s/.test(line) || LIST_ITEM.test(line)
}

/**
 * Split streaming Markdown into cacheable blocks.
 *
 * Every block except possibly the last is `complete`. The last block is open
 * while it can still grow; it becomes complete once a blank-line boundary has
 * been consumed. Trailing newlines alone are not a boundary.
 *
 * @param {string} text raw Markdown
 * @returns {Array<{text: string, start: number, end: number, complete: boolean}>}
 */
export function splitMarkdownBlocks(text) {
  const source = asText(text)
  if (!source) return []
  const records = lineRecords(source)
  const blocks = []
  let current = []
  let fence = null

  const flush = (complete) => {
    if (current.length === 0) return
    const first = current[0]
    const last = current[current.length - 1]
    blocks.push({
      text: source.slice(first.start, last.end),
      start: first.start,
      end: last.end,
      complete,
    })
    current = []
  }

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    const line = record.content
    if (fence) {
      current.push(record)
      if (fenceEnd(line, fence)) fence = null
      continue
    }
    const start = fenceStart(line)
    if (start) {
      fence = start
      current.push(record)
      continue
    }
    if (BLANK_LINE.test(line)) {
      if (current.length === 0) continue
      const next = nextContentRecord(records, index + 1)
      if (next && continuesBlock(next.content)) continue
      // A lone trailing newline is not a separator yet: more text appended on
      // the next line would still continue the same paragraph.
      if (!next && index === records.length - 1) continue
      flush(true)
      continue
    }
    current.push(record)
  }

  flush(false)
  return blocks
}

function lastTailLines(lines) {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (BLANK_LINE.test(lines[index])) return lines.slice(index + 1)
  }
  return lines
}

function findRunEnd(text, from, char, length) {
  let index = from
  while (index < text.length) {
    if (text.charAt(index) !== char) {
      index += 1
      continue
    }
    let end = index
    while (end < text.length && text.charAt(end) === char) end += 1
    if (end - index === length) return index
    index = end
  }
  return -1
}

/**
 * Match a parenthesised link destination. Returns the closing index, or the
 * number of `)` still needed when the destination is unterminated.
 */
function matchParen(text, openIndex) {
  let depth = 0
  let index = openIndex
  while (index < text.length) {
    const char = text.charAt(index)
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth === 0) return { close: index, missing: 0 }
    }
    index += 1
  }
  return { close: -1, missing: Math.max(depth, 1) }
}

/**
 * Scan the final paragraph for an open `**` and/or an unterminated link.
 * Fenced lines are passed in already blanked by the caller. Link destinations
 * are skipped, so markers inside a URL do not count.
 */
function scanInline(text) {
  let openStrong = false
  const stack = []
  let index = 0
  while (index < text.length) {
    const char = text.charAt(index)
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === '`') {
      let run = 1
      while (text.charAt(index + run) === '`') run += 1
      const close = findRunEnd(text, index + run, '`', run)
      // An unterminated code span is literal text, not inline Markdown, but a
      // strong marker opened before it can still be repaired after it.
      if (close < 0) break
      index = close + run
      continue
    }
    if (char === '*') {
      if (text.charAt(index + 1) === '*') {
        // A delimiter run only opens when followed by content and only closes
        // when preceded by content. This keeps a literal trailing `**` from
        // being repaired into `****`.
        const canClose = index > 0 && !/\s/.test(text.charAt(index - 1))
        const canOpen = index + 2 < text.length && !/\s/.test(text.charAt(index + 2))
        if (openStrong && canClose) openStrong = false
        else if (!openStrong && canOpen) openStrong = true
        index += 2
        continue
      }
      index += 1
      continue
    }
    if (char === '[') {
      stack.push(index)
      index += 1
      continue
    }
    if (char === ']') {
      if (stack.length === 0) {
        index += 1
        continue
      }
      stack.pop()
      if (stack.length === 0 && text.charAt(index + 1) === '(') {
        const paren = matchParen(text, index + 1)
        if (paren.close < 0) return { openStrong, linkSuffix: ')'.repeat(paren.missing) }
        index = paren.close + 1
        continue
      }
      index += 1
      continue
    }
    index += 1
  }
  return { openStrong, linkSuffix: stack.length > 0 ? ']'.repeat(stack.length) : '' }
}

function splitRow(line) {
  let value = String(line).trim()
  if (value.charAt(0) === '|') value = value.slice(1)
  if (value.charAt(value.length - 1) === '|' && value.charAt(value.length - 2) !== '\\') {
    value = value.slice(0, -1)
  }
  const cells = []
  let current = ''
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index)
    if (char === '\\' && value.charAt(index + 1) === '|') {
      current += '|'
      index += 1
      continue
    }
    if (char === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  cells.push(current.trim())
  return cells
}

function isDelimiterLine(line) {
  const value = String(line).trim()
  if (!value) return false
  return splitRow(value).every((cell) => DELIMITER_CELL.test(cell))
}

function isTableHeaderLine(line) {
  const raw = String(line)
  const leading = /^[ \t]*/.exec(raw)[0].length
  if (leading > 3) return false
  const value = raw.trim()
  if (!value || isDelimiterLine(value)) return false
  // Require a leading pipe: without it a prose line containing a pipe is
  // indistinguishable from a GFM header row until its delimiter arrives.
  return value.charAt(0) === '|'
}

function isPartialDelimiterLine(line, headerCells) {
  const value = String(line).trim()
  if (!value || !PARTIAL_DELIMITER.test(value)) return false
  const cells = splitRow(value)
  if (cells.length !== headerCells) return true
  return !cells.every((cell) => DELIMITER_CELL.test(cell))
}

function delimiterFor(cellCount, hints) {
  const cells = []
  const count = Math.max(1, cellCount)
  for (let index = 0; index < count; index += 1) {
    const hint = hints && hints[index] ? hints[index] : ''
    const left = hint.charAt(0) === ':'
    const right = hint.charAt(hint.length - 1) === ':'
    cells.push(left && right ? ':---:' : left ? ':---' : right ? '---:' : '---')
  }
  return '| ' + cells.join(' | ') + ' |'
}

function hasActiveTable(lines) {
  for (let index = 1; index < lines.length; index += 1) {
    if (!isDelimiterLine(lines[index]) || !isTableHeaderLine(lines[index - 1])) continue
    if (splitRow(lines[index - 1]).length === splitRow(lines[index]).length) return true
  }
  return false
}

/**
 * Return the repair for an unterminated table at the tail of the block, or null.
 * Two shapes are repaired: a header row with no delimiter row yet, and a
 * half-typed delimiter row (replaced with a valid one matching the header).
 */
function findTableRepair(lines) {
  if (lines.length === 0 || hasActiveTable(lines)) return null
  const last = lines[lines.length - 1]
  const previous = lines.length > 1 ? lines[lines.length - 2] : ''
  if (previous && isTableHeaderLine(previous) && isPartialDelimiterLine(last, splitRow(previous).length)) {
    return {
      delimiter: delimiterFor(splitRow(previous).length, splitRow(last)),
      replaceLast: true,
    }
  }
  if (isTableHeaderLine(last)) {
    return { delimiter: delimiterFor(splitRow(last).length), replaceLast: false }
  }
  return null
}

/**
 * Repair only the final unterminated construct of a streaming Markdown string.
 *
 * The returned `text` is safe to parse immediately; it is idempotent, so
 * calling this again on the output produces the same string. `openFence` and
 * `openInline` say which tail markers had to be closed; `openTable` says a
 * table delimiter was synthesised. `openStrong` / `openLink` split the inline
 * case, and `repairs` lists the applied kinds in order. When a fence was open,
 * `fence` describes the synthetic closer (`marker`, `length`, `lang`) and
 * whether any code line has arrived yet (`hasBody`); it is null otherwise.
 *
 * @param {string} text raw Markdown, possibly mid-token
 * @returns {{
 *   text: string, openFence: boolean, openInline: boolean,
 *   openStrong: boolean, openLink: boolean, openTable: boolean,
 *   fence: null | {marker: string, length: number, lang: string, hasBody: boolean},
 *   changed: boolean, repairs: string[]
 * }}
 */
export function repairStreamingMarkdown(text) {
  const source = asText(text)
  const result = {
    text: source,
    openFence: false,
    openInline: false,
    openStrong: false,
    openLink: false,
    openTable: false,
    fence: null,
    changed: false,
    repairs: [],
  }
  const blocks = splitMarkdownBlocks(source)
  if (blocks.length === 0) return result
  const block = blocks[blocks.length - 1]
  // A block terminated by a blank line cannot contain a live tail construct.
  if (block.complete) return result

  const rawBlock = source.slice(block.start, block.end)
  const normalized = rawBlock.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const fences = scanFences(lines)

  if (fences.open) {
    const closer = fences.open.char.repeat(fences.open.length)
    // Blank lines inside an open fence are content, so the raw block may end
    // with a newline already; never insert an empty line before the closer.
    const separator = rawBlock.endsWith('\n') ? '' : '\n'
    const repaired = source.slice(0, block.start) + rawBlock + separator + closer + source.slice(block.end)
    // Metadata for the rendered "still streaming" code block: the marker that
    // has to be closed synthetically, its info string (language) and whether
    // any code line arrived yet. Repair never changes the parsed value beyond
    // the placeholder closer.
    const bodyLines = fences.openIndex >= 0 ? lines.slice(fences.openIndex + 1) : []
    return {
      ...result,
      text: repaired,
      openFence: true,
      fence: {
        marker: fences.open.char,
        length: fences.open.length,
        lang: fenceLanguage(fences.open.info),
        hasBody: bodyLines.some((line) => line.trim() !== ''),
      },
      changed: true,
      repairs: ['fence'],
    }
  }

  const tailLines = lastTailLines(lines)
  const tailStart = lines.length - tailLines.length
  const scannableLines = tailLines.map((line, index) =>
    fences.fenced[tailStart + index] ? ' '.repeat(line.length) : line,
  )
  const inline = scanInline(scannableLines.join('\n'))
  const table = findTableRepair(scannableLines)
  const inlineSuffix = inline.linkSuffix + (inline.openStrong ? '**' : '')
  const repairs = []
  if (inline.openStrong) repairs.push('strong')
  if (inline.linkSuffix) repairs.push('link')
  if (table) repairs.push('table')

  let repairedBlock = rawBlock + inlineSuffix
  if (table) {
    if (table.replaceLast) {
      const newline = rawBlock.lastIndexOf('\n')
      if (newline >= 0) {
        let head = rawBlock.slice(0, newline)
        let ending = '\n'
        if (head.charAt(head.length - 1) === '\r') {
          head = head.slice(0, -1)
          ending = '\r\n'
        }
        repairedBlock = head + inlineSuffix + ending + table.delimiter
      } else {
        repairedBlock = table.delimiter
      }
    } else {
      repairedBlock = rawBlock + inlineSuffix + '\n' + table.delimiter
    }
  }

  return {
    ...result,
    text: source.slice(0, block.start) + repairedBlock + source.slice(block.end),
    openInline: inline.openStrong || Boolean(inline.linkSuffix),
    openStrong: inline.openStrong,
    openLink: Boolean(inline.linkSuffix),
    openTable: Boolean(table),
    changed: repairs.length > 0,
    repairs,
  }
}

function combineTrees(trees) {
  if (trees.length === 0) return { type: 'root', children: [] }
  if (trees.length === 1) return trees[0]
  const children = []
  for (const tree of trees) {
    if (tree && Array.isArray(tree.children)) children.push(...tree.children)
  }
  return { type: 'root', children }
}

/**
 * Completed-block cache. `parse(text)` must return an mdast root.
 *
 * On every call the text is split into blocks; complete blocks whose text is
 * unchanged reuse their previous tree, while the final open block is always
 * re-parsed because it can still grow. Trees are concatenated under a synthetic
 * root (a single-block document returns the parser's root unchanged). Reused
 * subtrees keep their own `position` offsets, which are relative to their block
 * rather than to the whole document.
 *
 * @param {(text: string) => object} parse block parser
 * @returns {{parse: (text: string) => {tree: object, stats: object}, reset: () => void}}
 */
export function createMarkdownBlockCache(parse) {
  const parseBlock =
    typeof parse === 'function' ? parse : parse && typeof parse.parse === 'function' ? parse.parse : null
  if (typeof parseBlock !== 'function') {
    throw new TypeError('createMarkdownBlockCache requires a parse(text) function')
  }
  let cachedTexts = []
  let cachedTrees = []

  function reset() {
    cachedTexts = []
    cachedTrees = []
  }

  function parseText(text) {
    const blocks = splitMarkdownBlocks(text)
    const trees = []
    let reusedBlocks = 0
    let parsedBlocks = 0
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index]
      if (block.complete && index < cachedTexts.length && cachedTexts[index] === block.text && cachedTrees[index]) {
        trees.push(cachedTrees[index])
        reusedBlocks += 1
        continue
      }
      trees.push(parseBlock(block.text))
      parsedBlocks += 1
    }
    cachedTexts = blocks.map((block) => block.text)
    cachedTrees = trees
    return {
      tree: combineTrees(trees),
      stats: {
        blocks: blocks.length,
        completedBlocks: blocks.filter((block) => block.complete).length,
        reusedBlocks,
        parsedBlocks,
      },
    }
  }

  return { parse: parseText, reset }
}

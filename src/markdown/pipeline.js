// Markdown parsing with the same stack the host uses:
// micromark + mdast-util-from-markdown + GFM.
//
// Rendering lives in render.js; this module only produces the mdast tree so
// the two can be tested independently.

import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfm } from 'micromark-extension-gfm'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { protectMarkdownMath, restoreMathInMdast } from './math.js'
import { repairStreamingMarkdown, createMarkdownBlockCache } from './stream-repair.js'

/**
 * Parse markdown into an mdast tree.
 * @param {string} text raw markdown
 * @returns {object} mdast Root node
 */
export function parseMarkdown(text) {
  const { text: protectedText, stash } = protectMarkdownMath(String(text || ''))
  const tree = fromMarkdown(protectedText, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  })
  return stash.length > 0 ? restoreMathInMdast(tree, stash) : tree
}

/** Collect the language of the first fenced code block, for diagnostics. */
export function firstCodeLanguage(tree) {
  const seen = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'code') seen.push(node.lang || '')
    for (const child of node.children || []) walk(child)
  }
  walk(tree)
  return seen[0] || ''
}

function streamingResult(tree, source, tail, stats) {
  return {
    tree,
    raw: source,
    text: tail.text,
    repaired: tail.changed,
    openFence: tail.openFence,
    fence: tail.fence || null,
    openInline: tail.openInline,
    openStrong: tail.openStrong,
    openLink: tail.openLink,
    openTable: tail.openTable,
    repairs: tail.repairs,
    stats,
  }
}

/**
 * Parse one streaming snapshot: repair the unterminated tail, then parse the
 * repaired text as a whole. Stateless, so repeated snapshots re-parse
 * everything; share a `createStreamingMarkdownParser()` instance when the text
 * grows token by token and completed blocks should stay cached.
 *
 * @param {string} text raw Markdown, possibly mid-token
 * @returns {object} `{ tree, raw, text, repaired, openFence, openInline, ... }`
 */
export function parseMarkdownStreaming(text) {
  const source = String(text == null ? '' : text)
  const tail = repairStreamingMarkdown(source)
  return streamingResult(parseMarkdown(tail.text), source, tail, null)
}

/**
 * Streaming parser with a completed-block cache. Create one per streamed
 * message; call `parse(fullTextSoFar)` on every token. Completed blocks whose
 * text did not change reuse their mdast subtree, only the open tail block is
 * re-parsed.
 *
 * @param {{parse?: (text: string) => object}} [options]
 * @returns {{parse: (text: string) => object, reset: () => void}}
 */
export function createStreamingMarkdownParser(options = {}) {
  const parse = typeof options.parse === 'function' ? options.parse : parseMarkdown
  const cache = createMarkdownBlockCache(parse)
  return {
    parse(text) {
      const source = String(text == null ? '' : text)
      const tail = repairStreamingMarkdown(source)
      const parsed = cache.parse(tail.text)
      return streamingResult(parsed.tree, source, tail, parsed.stats)
    },
    reset() {
      cache.reset()
    },
  }
}

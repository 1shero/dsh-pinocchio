// The LibreOfficeKit in the DSH runtime does not accept RTF at all (its capability
// list covers doc/docx/odt, xls/xlsx/ods, ppt/pptx/odp). Plenty of ".doc" files in
// the wild are RTF inside, so they still deserve a preview: flatten the markup to
// plain text rather than showing an error.

/** Destinations whose content is not document text (already past the opening brace). */
const SKIP_DESTINATIONS =
  /^\\\*?\\?(fonttbl|colortbl|stylesheet|info|pict|objdata|object|header|footer|headerl|headerr|footerl|footerr|footnote|annotation|field|fldinst|listtable|listoverridetable|rsidtbl|generator|themedata|colorschememapping|latentstyles|datastore|xmlnstbl|mmathPr|wgrffmtfilter|filetbl|revtbl|pntext|pntxta|pntxtb)/i

const CODEPAGE = /\\(?:ansicpg|ansicpg)(\d+)/i

/**
 * Convert RTF bytes to readable plain text.
 * Handles paragraphs, tabs, hex escapes (decoded with the document codepage, so
 * `\ansicpg936` documents keep their Chinese text), unicode escapes, and drops
 * groups that carry no document text.
 * @param {Buffer|Uint8Array} input
 * @returns {string} plain text
 */
export function rtfToText(input) {
  const source = Buffer.from(input)
    .toString('latin1')
    .replace(/^\uFEFF/, '')
  const codepageMatch = CODEPAGE.exec(source.slice(0, 2000))
  const codepage = codepageMatch ? Number(codepageMatch[1]) : 1252

  /** @type {Array<string|number[]>} */
  const chunks = []
  let bytes = []
  const flushBytes = () => {
    if (bytes.length === 0) return
    chunks.push(bytes)
    bytes = []
  }
  const pushText = (value) => {
    if (!value) return
    flushBytes()
    chunks.push(value)
  }

  let depth = 0
  let skipDepth = -1
  let index = 0

  while (index < source.length) {
    const ch = source[index]
    if (ch === '{') {
      depth += 1
      index += 1
      if (SKIP_DESTINATIONS.test(source.slice(index, index + 40))) skipDepth = depth
      continue
    }
    if (ch === '}') {
      if (skipDepth === depth) skipDepth = -1
      depth = Math.max(0, depth - 1)
      index += 1
      continue
    }
    if (ch === '\\') {
      const next = source[index + 1]
      if (next === "'") {
        const code = parseInt(source.slice(index + 2, index + 4), 16)
        if (skipDepth < 0 && !Number.isNaN(code)) bytes.push(code)
        index += 4
        continue
      }
      if (next === '\\' || next === '{' || next === '}') {
        if (skipDepth < 0) pushText(next)
        index += 2
        continue
      }
      if (next === '*') {
        skipDepth = depth
        index += 2
        continue
      }
      const match = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(source.slice(index))
      if (match) {
        const word = match[1].toLowerCase()
        const argument = match[2]
        index += match[0].length
        if (skipDepth >= 0) continue
        if (word === 'par' || word === 'line' || word === 'sect' || word === 'page') pushText('\n')
        else if (word === 'tab') pushText('\t')
        else if (word === 'cell') pushText('\t')
        else if (word === 'row') pushText('\n')
        else if (word === 'u' && argument !== undefined) {
          const code = Number(argument)
          pushText(String.fromCharCode(code < 0 ? code + 65536 : code))
        } else if (word === 'emdash') pushText('—')
        else if (word === 'endash') pushText('–')
        else if (word === 'bullet') pushText('•')
        else if (word === 'lquote') pushText('‘')
        else if (word === 'rquote') pushText('’')
        else if (word === 'ldblquote') pushText('“')
        else if (word === 'rdblquote') pushText('”')
        continue
      }
      index += 1
      continue
    }
    if (ch === '\r') {
      index += 1
      continue
    }
    if (ch === '\n') {
      pushText('\n')
      index += 1
      continue
    }
    if (skipDepth < 0) pushText(ch)
    index += 1
  }
  flushBytes()

  let decoder = null
  if (codepage === 936) {
    try {
      decoder = new TextDecoder('gbk')
    } catch (error) {
      decoder = null
    }
  } else if (codepage === 65001) {
    decoder = new TextDecoder('utf-8')
  }

  const text = chunks
    .map((chunk) => {
      if (typeof chunk === 'string') return chunk
      if (decoder) {
        try {
          return decoder.decode(Buffer.from(chunk))
        } catch (error) {
          /* fall through */
        }
      }
      return Buffer.from(chunk).toString('latin1')
    })
    .join('')

  return text
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

import {
  createMarkdownFenceTracker,
  findMarkdownLineEnd,
  forEachMarkdownLine
} from './markdown-fence-scanner'
import { MARKDOWN_HTML_BLOCK_TAGS } from './markdown-code-span-scanner'

export type MarkdownLiteralRange = readonly [start: number, end: number]

export type MarkdownLiteralSource = {
  source: string
  ranges: readonly MarkdownLiteralRange[]
}

export const MARKDOWN_LITERAL_TEXT_CLASS = 'markdown-literal-text'

const MAX_RUN = 1024
const MAX_CONTAINER = 16_000
const MAX_DELIMITERS = 512
const MAX_DOCUMENT_DELIMITERS = 16_384
const LEADING_SPACING = /[ \t]*/y
const QUOTE_PREFIX = / {0,3}>[ \t]?/y
const LIST_PREFIX = / {0,3}(?:(\d{1,9})([.)])|([-+*])) {1,4}(?! )/y
const HEADING_OR_BREAK =
  / {0,3}(?:#{1,6}(?:[ \t]|(?=[\r\n]|$))|(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})(?=[\r\n]|$))/y
const SETEXT_UNDERLINE = / {0,3}(?:=+|-+)[ \t]*(?=[\r\n]|$)/y
const LINK_START = /^!?\[([^[\]\r\n]*)\]\(/
const AUTOLINK = /^(?:https?:\/\/|www\.)[a-z\d][^\s<>[\]`*]*$|^<[a-z][a-z\d+.-]{1,31}:[^\s<>]+>$/i
const MARKUP_IN_LABEL = /[*_~`[\]<>\\$&]/
const HTML_BLOCK_TAG = new RegExp(`^</?(?:${MARKDOWN_HTML_BLOCK_TAGS})(?=[ \\t]|/?>|$)`, 'i')
const COMPLETE_HTML_TAG =
  /^<(?:\/[a-z][a-z\d-]*[ \t]*|[a-z][a-z\d-]*(?:[ \t]+[a-z_:][a-z\d_.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^ \t"'=<>`]+))?)*[ \t]*\/?)>$/i

type HtmlBlockEnd = RegExp | 'blank'

function htmlBlockEnd(line: string, paragraphOpen: boolean): HtmlBlockEnd | undefined {
  if (/^<(?:pre|script|style|textarea)(?=[ \t>]|$)/i.test(line)) {
    return /<\/(?:pre|script|style|textarea)>/i
  }
  if (line.startsWith('<!--')) {
    return /-->/
  }
  if (line.startsWith('<?')) {
    return /\?>/
  }
  if (line.startsWith('<![CDATA[')) {
    return /\]\]>/
  }
  if (/^<![a-z]/i.test(line)) {
    return />/
  }
  if (HTML_BLOCK_TAG.test(line) || (!paragraphOpen && COMPLETE_HTML_TAG.test(line.trimEnd()))) {
    return 'blank'
  }
  return undefined
}

function standaloneLinkLabel(run: string): string | null {
  if (AUTOLINK.test(run)) {
    return ''
  }
  const opening = LINK_START.exec(run)
  if (!opening || !run.endsWith(')')) {
    return null
  }
  const start = opening[0].length
  const end = run.length - 1
  if (run[start] === '<') {
    return run[end - 1] === '>' && !/[<>\r\n]/.test(run.slice(start + 1, end - 1))
      ? opening[1]
      : null
  }
  if (/\s/.test(run.slice(start, end))) {
    return null
  }
  let depth = 0
  for (let index = start; index < end; index += 1) {
    switch (run[index]) {
      case '\\':
        if (++index === end) {
          return null
        }
        break
      case '(':
        if (++depth > 32) {
          return null
        }
        break
      case ')':
        if (--depth < 0) {
          return null
        }
        break
      case '<':
      case '>':
        return null
    }
  }
  return depth === 0 ? opening[1] : null
}

/** A large inline container can make the parser repeatedly rescan the same input. */
export function scanMarkdownLiteralRanges(source: string): readonly MarkdownLiteralRange[] {
  const ranges: MarkdownLiteralRange[] = []
  let fence = createMarkdownFenceTracker(true)
  let quoteDepth = 0
  let listIndent = 0
  let listMarker: string | undefined
  let paragraphOpen = false
  let htmlEnd: HtmlBlockEnd | undefined
  let start = -1
  let end = 0
  let admittedDelimiters = 0

  function finishContainer(): void {
    if (start === -1) {
      return
    }
    const container = source.slice(start, end)
    const label = standaloneLinkLabel(container.trim())
    const text = label ?? container
    let literal = text.length > MAX_CONTAINER
    let delimiters = 0
    if (!literal) {
      const delimiter = /[*_~`[\]<]/g
      while (delimiter.test(text)) {
        delimiters += 1
        if (
          delimiters > MAX_DELIMITERS ||
          admittedDelimiters + delimiters > MAX_DOCUMENT_DELIMITERS
        ) {
          literal = true
          break
        }
      }
      if (!literal && (label === null || MARKUP_IN_LABEL.test(label))) {
        for (const [run] of text.matchAll(/\S+/g)) {
          if (run.length > MAX_RUN && (label !== null || standaloneLinkLabel(run) === null)) {
            literal = true
            break
          }
        }
      }
    }
    if (literal) {
      ranges.push([start, end])
    } else {
      admittedDelimiters += delimiters
    }
    start = -1
  }

  forEachMarkdownLine(source, (lineStart, lineEnd) => {
    const contentStart = lineStart === 0 && source.charCodeAt(0) === 0xfeff ? 1 : lineStart
    let depth = 0
    let proseStart = contentStart
    QUOTE_PREFIX.lastIndex = contentStart
    while (QUOTE_PREFIX.test(source)) {
      depth += 1
      proseStart = QUOTE_PREFIX.lastIndex
    }
    LEADING_SPACING.lastIndex = proseStart
    LEADING_SPACING.test(source)
    const indent = LEADING_SPACING.lastIndex - proseStart
    const blank = proseStart + indent >= lineEnd
    const changedQuote = depth !== quoteDepth
    const leftList = !blank && indent < listIndent
    const siblingMarker = leftList && !changedQuote ? listMarker : undefined
    if (changedQuote || leftList) {
      if (fence.insideFence) {
        fence = createMarkdownFenceTracker(true)
      }
      listIndent = 0
      listMarker = undefined
      htmlEnd = undefined
    }
    if (changedQuote) {
      paragraphOpen = false
    }
    quoteDepth = depth
    let fenceStart = proseStart + listIndent
    const insideFence = fence.insideFence
    if (htmlEnd === 'blank' && blank) {
      htmlEnd = undefined
    }
    if (!insideFence && !htmlEnd && !blank) {
      LIST_PREFIX.lastIndex = fenceStart
      for (let item = LIST_PREFIX.exec(source); item; item = LIST_PREFIX.exec(source)) {
        const marker = item[2] ?? item[3]
        if (item[1] && Number(item[1]) !== 1 && paragraphOpen && siblingMarker !== marker) {
          break
        }
        fenceStart = LIST_PREFIX.lastIndex
        listMarker = marker
        paragraphOpen = false
      }
      listIndent = fenceStart - proseStart
    }
    LEADING_SPACING.lastIndex = fenceStart
    LEADING_SPACING.test(source)
    const htmlStart = LEADING_SPACING.lastIndex
    if (
      !insideFence &&
      !blank &&
      !htmlEnd &&
      htmlStart - fenceStart < 4 &&
      source[htmlStart] === '<'
    ) {
      htmlEnd = htmlBlockEnd(source.slice(htmlStart, lineEnd), paragraphOpen)
    }
    const inHtml = htmlEnd !== undefined
    if (htmlEnd instanceof RegExp && htmlEnd.test(source.slice(fenceStart, lineEnd))) {
      htmlEnd = undefined
    }
    if (
      (!inHtml && fenceStart < lineEnd && fence.consumeRange(source, fenceStart, lineEnd)) ||
      insideFence ||
      blank
    ) {
      paragraphOpen = false
      finishContainer()
      return
    }
    HEADING_OR_BREAK.lastIndex = fenceStart
    SETEXT_UNDERLINE.lastIndex = fenceStart
    paragraphOpen =
      !inHtml && !HEADING_OR_BREAK.test(source) && !(paragraphOpen && SETEXT_UNDERLINE.test(source))
    if (start === -1) {
      start = contentStart
    }
    end = lineEnd
  })
  finishContainer()
  return ranges
}

/** Keep offsets and line breaks identical for block splitting, tree reuse and word fades. */
export function maskMarkdownLiteralRanges(
  source: string,
  ranges: readonly MarkdownLiteralRange[]
): string {
  if (!ranges.length) {
    return source
  }
  const chunks: string[] = []
  let cursor = 0
  for (const [start, end] of ranges) {
    chunks.push(
      source.slice(cursor, start),
      source.slice(start, end).replace(/[^\r\n]+/g, (line) => 'a'.repeat(line.length))
    )
    cursor = end
  }
  chunks.push(source.slice(cursor))
  return chunks.join('')
}

function followsBlankLine(source: string, offset: number): boolean {
  if (source[offset - 1] !== '\r' && source[offset - 1] !== '\n') {
    return false
  }
  let index = offset - (source.slice(offset - 2, offset) === '\r\n' ? 3 : 2)
  while (source[index] === ' ' || source[index] === '\t') {
    index -= 1
  }
  return source[index] === '\r' || source[index] === '\n'
}

/** A suffix of single-line literals separated by blank lines needs no inline parse. */
export function isolatedMarkdownLiteralSuffix(
  masked: string,
  ranges: readonly MarkdownLiteralRange[],
  base = 0
): number {
  const first = ranges.findIndex(([start]) => start >= base)
  if (first === -1 || ranges.length - first < 8) {
    return -1
  }
  const cut = ranges[first][0] - base
  // HTML, fences, references and math can reach past a blank line.
  if (cut > 0 && (!followsBlankLine(masked, cut) || /[<>[\]`~$\\]/.test(masked.slice(0, cut)))) {
    return -1
  }
  let offset = cut
  for (let index = first; index < ranges.length; index += 1) {
    const start = ranges[index][0] - base
    const end = ranges[index][1] - base
    if (
      (start > offset &&
        (!followsBlankLine(masked, start) || /[^ \t\r\n]/.test(masked.slice(offset, start)))) ||
      findMarkdownLineEnd(masked, start) !== end
    ) {
      return -1
    }
    offset = end
  }
  return /[^ \t\r\n]/.test(masked.slice(offset)) ? -1 : first
}

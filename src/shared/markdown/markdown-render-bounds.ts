import { createMarkdownFenceTracker, forEachMarkdownLine } from './markdown-fence-scanner'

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
const LIST_PREFIX = / {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}(?! )/y
const LINK_START = /^!?\[[^[\]]{0,999}\]\(/
const AUTOLINK = /^(?:https?:\/\/|www\.)[^<>[\]`*]+$|^<[a-z][a-z\d+.-]{1,31}:[^<>]+>$/i

function isStandaloneLink(run: string): boolean {
  if (AUTOLINK.test(run)) {
    return true
  }
  const opening = LINK_START.exec(run)
  if (!opening || !run.endsWith(')')) {
    return false
  }
  const start = opening[0].length
  const end = run.length - 1
  if (run[start] === '<') {
    return run[end - 1] === '>' && !/[<>]/.test(run.slice(start + 1, end - 1))
  }
  let depth = 0
  for (let index = start; index < end; index += 1) {
    switch (run[index]) {
      case '\\':
        if (++index === end) {
          return false
        }
        break
      case '(':
        depth += 1
        break
      case ')':
        if (--depth < 0) {
          return false
        }
        break
      case '<':
      case '>':
        return false
    }
  }
  return depth === 0
}

/** A large inline container can make the parser repeatedly rescan the same input. */
export function scanMarkdownLiteralRanges(source: string): readonly MarkdownLiteralRange[] {
  const ranges: MarkdownLiteralRange[] = []
  let fence = createMarkdownFenceTracker(true)
  let quoteDepth = 0
  let listIndent = 0
  let start = -1
  let end = 0
  let admittedDelimiters = 0

  function finishContainer(): void {
    if (start === -1) {
      return
    }
    let literal = end - start > MAX_CONTAINER
    let delimiters = 0
    if (!literal) {
      const text = source.slice(start, end)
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
      if (!literal) {
        for (const [run] of text.matchAll(/\S+/g)) {
          if (run.length > MAX_RUN && !isStandaloneLink(run)) {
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
    if (depth !== quoteDepth || (!blank && indent < listIndent)) {
      if (fence.insideFence) {
        fence = createMarkdownFenceTracker(true)
      }
      listIndent = 0
    }
    quoteDepth = depth
    let fenceStart = proseStart + listIndent
    const insideFence = fence.insideFence
    if (!insideFence && !blank) {
      LIST_PREFIX.lastIndex = fenceStart
      while (LIST_PREFIX.test(source)) {
        fenceStart = LIST_PREFIX.lastIndex
      }
      listIndent = fenceStart - proseStart
    }
    if (
      (fenceStart < lineEnd && fence.consumeRange(source, fenceStart, lineEnd)) ||
      insideFence ||
      blank
    ) {
      finishContainer()
      return
    }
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

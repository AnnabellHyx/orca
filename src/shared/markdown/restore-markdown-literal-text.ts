import type { Data, Root, RootContent } from 'mdast'
import type { Literal } from 'unist'
import { MARKDOWN_LITERAL_TEXT_CLASS, type MarkdownLiteralSource } from './markdown-render-bounds'

type MarkdownLiteralText = Literal & { type: 'literalText'; value: string; data: Data }

declare module 'mdast' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- Registers a node with mdast.
  interface RootContentMap {
    literalText: MarkdownLiteralText
  }
}

/** Restore literals before other transforms can read or rewrite the placeholder text. */
export function restoreMarkdownLiteralText(
  root: Root,
  { source, ranges }: MarkdownLiteralSource
): void {
  const children: RootContent[] = []
  const bom = Number(source.charCodeAt(0) === 0xfeff)
  const startOf = (node: RootContent): number => (node.position?.start.offset ?? Infinity) + bom
  const endOf = (node: RootContent): number => (node.position?.end.offset ?? Infinity) + bom
  let childIndex = 0
  let rangeIndex = 0

  while (rangeIndex < ranges.length) {
    let [start, end] = ranges[rangeIndex++]
    while (childIndex < root.children.length && endOf(root.children[childIndex]) <= start) {
      children.push(root.children[childIndex++])
    }
    const first = root.children[childIndex]
    let last: RootContent | undefined
    // A multiline HTML block can contain several literals separated by blank lines.
    for (;;) {
      while (childIndex < root.children.length && startOf(root.children[childIndex]) < end) {
        last = root.children[childIndex++]
        start = Math.min(start, startOf(last))
        end = Math.max(end, endOf(last))
      }
      const next = ranges[rangeIndex]
      if (!next || next[0] >= end) {
        break
      }
      rangeIndex += 1
      end = Math.max(end, next[1])
    }
    const value = source.slice(start, end)
    children.push({
      type: 'literalText',
      value,
      ...(first?.position && last?.position
        ? { position: { start: first.position.start, end: last.position.end } }
        : {}),
      data: {
        hName: 'span',
        hProperties: { className: [MARKDOWN_LITERAL_TEXT_CLASS] },
        hChildren: [{ type: 'text', value }]
      }
    })
  }
  while (childIndex < root.children.length) {
    children.push(root.children[childIndex++])
  }
  root.children = children
}

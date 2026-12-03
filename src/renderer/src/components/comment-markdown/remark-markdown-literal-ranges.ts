import type { Root } from 'mdast'
import type { MarkdownLiteralSource } from '../../../../shared/markdown/markdown-render-bounds'
import { restoreMarkdownLiteralText } from '../../../../shared/markdown/restore-markdown-literal-text'

export function remarkMarkdownLiteralRanges(literal: MarkdownLiteralSource): (root: Root) => void {
  return (root) => restoreMarkdownLiteralText(root, literal)
}

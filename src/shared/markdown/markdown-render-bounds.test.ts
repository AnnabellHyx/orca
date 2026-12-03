// @vitest-environment happy-dom
import { createElement } from 'react'
import Markdown from 'react-markdown'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import providerText from '../../../config/scripts/performance/native-chat/native-chat-4a-provider-text.cjs'
import { withMarkdownLiteralText } from '../../renderer/src/components/comment-markdown/comment-markdown-literal-text'
import { splitMarkdownTopLevelBlocks } from '../../renderer/src/components/comment-markdown/markdown-top-level-blocks'
import { remarkMarkdownLiteralRanges } from '../../renderer/src/components/comment-markdown/remark-markdown-literal-ranges'
import { nativeChatFindText } from '../native-chat/find/native-chat-find-text'
import { chatMarkdownRemarkPlugins, commentMarkdownRehypePlugins } from './chat-markdown-pipeline'
import { maskMarkdownLiteralRanges, scanMarkdownLiteralRanges } from './markdown-render-bounds'

describe('Markdown literal ranges', () => {
  it('keeps UTF-16 offsets, blank lines and fenced code intact', () => {
    const fenced = `> \`\`\`txt\r\n> ${'*x'.repeat(800)}\r\n> \`\`\`\t\r\n\r\n`
    const literal = `  ${'😀'.repeat(700)}\r\n*End*  `
    const trailing = '\r\n \t\r\n**After**'
    const source = fenced + literal + trailing
    const ranges = scanMarkdownLiteralRanges(source)
    expect(ranges).toEqual([[fenced.length, fenced.length + literal.length]])
    const masked = maskMarkdownLiteralRanges(source, ranges)
    expect(masked.length).toBe(source.length)
    expect(masked).toBe(fenced + literal.replace(/[^\r\n]/g, 'a') + trailing)
    expect(nativeChatFindText(source).split('\0')).toContain(literal)
  })

  it('keeps a growing runaway container literal after it trips the bound', () => {
    for (const length of [1024, 1025, 2048, 16_000, 160_000]) {
      const source = 'AV.VVx'.repeat(Math.ceil(length / 6)).slice(0, length)
      expect(scanMarkdownLiteralRanges(source)).toEqual(length === 1024 ? [] : [[0, length]])
    }
  })

  it('preserves formatted fixtures, dense lists and realistic long tables', () => {
    const table = [
      '| Project | File | Command | State | Issue |',
      '| --- | --- | --- | --- | --- |',
      ...Array.from(
        { length: 50 },
        (_, row) =>
          `| Project ${row} | \`src/entry.ts\` | \`pnpm test\` | **Ready** | \`TEAM-${row}\` |`
      )
    ].join('\n')
    const list = Array.from(
      { length: 40 },
      (_, row) => `* **Step ${row}** Run \`pnpm test\` and check [the docs](https://example.com).`
    ).join('\n')
    for (const source of [providerText.prose(160_000, 'document'), table, list]) {
      expect(scanMarkdownLiteralRanges(source)).toEqual([])
    }
  })

  it('preserves long URLs and resumes Markdown when a long image token closes', () => {
    const url = `https://example.com/${'x'.repeat(1500)}`
    const incomplete = `![seed](data:image/png;base64,${'A'.repeat(1500)}`
    expect(scanMarkdownLiteralRanges(url)).toEqual([])
    expect(scanMarkdownLiteralRanges(`[link](${url})`)).toEqual([])
    expect(scanMarkdownLiteralRanges(incomplete)).toEqual([[0, incomplete.length]])
    expect(scanMarkdownLiteralRanges(`${incomplete})`)).toEqual([])
  })

  it('exempts a complete destination while bounding markup in the label', () => {
    const url = `https://example.com/${'_'.repeat(17_000)}`
    const shorterUrl = `https://example.com/${'_'.repeat(600)}`
    const image = `![seed](data:image/png;base64,${'A'.repeat(17_000)})`
    const plainLabel = `[${'x'.repeat(1100)}](${url})`
    const runawayLabel = `[${'*x'.repeat(8000)}](${url})`
    expect(scanMarkdownLiteralRanges(plainLabel)).toEqual([])
    expect(scanMarkdownLiteralRanges(`[link](${shorterUrl})`)).toEqual([])
    expect(scanMarkdownLiteralRanges(image)).toEqual([])
    expect(scanMarkdownLiteralRanges(runawayLabel)).toEqual([[0, runawayLabel.length]])
    expect(nativeChatFindText(runawayLabel)).toBe(runawayLabel)
  })

  it('bounds prose after fence markers that Markdown reads as text', () => {
    const runaway = 'AV.VVx'.repeat(500)
    const ordered = `intro\n2. \`\`\`\n   ${runaway}`
    const raw = `<div>\n~~~\n\n${runaway}`
    const nested = `1. Intro\n2. \`\`\`\n   ${runaway}\n   \`\`\``
    expect(scanMarkdownLiteralRanges(ordered)).toEqual([[0, ordered.length]])
    expect(scanMarkdownLiteralRanges(raw)).toEqual([[11, raw.length]])
    expect(scanMarkdownLiteralRanges(nested)).toEqual([])
    expect(nativeChatFindText(ordered)).toBe(ordered)
    expect(nativeChatFindText(raw).split('\0')).toContain(runaway)
  })

  it('restores the original source when a multiline HTML node spans the literal range', () => {
    const seed = 'AV.VVx'.repeat(500)
    const source = `<pre>\n\n${seed}\n\n</pre>`
    const ranges = scanMarkdownLiteralRanges(source)
    const view = render(
      createElement(
        Markdown,
        {
          remarkPlugins: [
            [remarkMarkdownLiteralRanges, { source, ranges }],
            ...chatMarkdownRemarkPlugins
          ],
          rehypePlugins: commentMarkdownRehypePlugins,
          components: { span: withMarkdownLiteralText() }
        },
        maskMarkdownLiteralRanges(source, ranges)
      )
    )
    expect(view.container.textContent).toBe(source)
    view.unmount()
    expect(nativeChatFindText(source)).toBe(source)
  })

  it('keeps isolated literal paragraphs at their authored positions during splitting and Find', () => {
    const prefix = 'Summary\r\n\r\n'
    const paragraphs = Array.from({ length: 10 }, (_, index) => `${'*x'.repeat(600)}${index}`)
    const source = prefix + paragraphs.join('\r\n\r\n')
    const ranges = scanMarkdownLiteralRanges(source)
    const split = splitMarkdownTopLevelBlocks(
      maskMarkdownLiteralRanges(source, ranges),
      null,
      true,
      undefined,
      undefined,
      undefined,
      { source, ranges }
    )
    expect(split.blocks.slice(1).map(({ start, line, end }) => [start, line, end])).toEqual(
      paragraphs.map((paragraph, index) => {
        const start = prefix.length + index * 1205
        return [start, 3 + index * 2, start + paragraph.length]
      })
    )
    expect(nativeChatFindText(source).split('\0')).toEqual(['Summary', ...paragraphs])
  })
})

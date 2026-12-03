import { expect, it } from 'vitest'
import { splitMarkdownTopLevelBlocks } from '../../renderer/src/components/comment-markdown/markdown-top-level-blocks'
import { nativeChatFindText } from '../native-chat/find/native-chat-find-text'
import { maskMarkdownLiteralRanges, scanMarkdownLiteralRanges } from './markdown-render-bounds'

const seeds = [
  ['unbroken punctuated word', 'AV.VVx'],
  ['unbroken emphasis openers', '*x'],
  ['space-separated runs of emphasis openers', `${'*x'.repeat(500)} `],
  ['mixed emphasis openers', '*a_b* '],
  ['backtick openers', '`x '],
  ['dense short paragraphs', `${'*x'.repeat(64)}\n\n`],
  ['plain prose', `${'The worker checks the journal and reads the result. '.repeat(10)}\n\n`]
] as const

const fill = (seed: string, length: number): string =>
  seed.repeat(Math.ceil(length / seed.length)).slice(0, length)

function split(source: string): void {
  const ranges = scanMarkdownLiteralRanges(source)
  splitMarkdownTopLevelBlocks(maskMarkdownLiteralRanges(source, ranges), null, true)
}

function medianMilliseconds(run: () => void): number {
  run()
  const samples = Array.from({ length: 7 }, () => {
    const start = performance.now()
    run()
    return performance.now() - start
  })
  return samples.sort((left, right) => left - right)[3]
}

// PR #55760: Repeated punctuation drove the live Markdown split and host Find into multi-second parses.
it.each(seeds)('bounds the split and host Find at 160k for %s', (_, seed) => {
  const small = fill(seed, 16_000)
  const large = fill(seed, 160_000)
  split(large)
  const smallSplit = medianMilliseconds(() => split(small))
  const largeSplit = medianMilliseconds(() => split(large))
  const find = medianMilliseconds(() => void nativeChatFindText(large))
  expect(largeSplit).toBeLessThanOrEqual(12 * smallSplit)
  expect(largeSplit).toBeLessThanOrEqual(150)
  expect(find).toBeLessThanOrEqual(200)
})

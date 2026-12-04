import { expect, it } from 'vitest'
import { nativeChatModelDuplicateNameDetails } from './native-chat-model-duplicate-names'

it('gives every row that shares a name a detail no other such row shows', () => {
  const rows = [
    { value: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6', description: 'Anthropic' },
    {
      value: 'amazon-bedrock/us.anthropic.claude-sonnet-4-6',
      label: 'Claude Sonnet 4.6',
      description: 'Bedrock'
    },
    {
      value: 'amazon-bedrock/global.anthropic.claude-sonnet-4-6',
      label: 'Claude Sonnet 4.6',
      description: 'Bedrock'
    },
    { value: 'opus', label: 'Opus', description: 'Best for everyday, complex tasks' }
  ]
  expect(
    Object.fromEntries(nativeChatModelDuplicateNameDetails(rows, (row) => row.label ?? ''))
  ).toEqual({
    'anthropic/claude-sonnet-4-6': 'Anthropic',
    'amazon-bedrock/us.anthropic.claude-sonnet-4-6':
      'amazon-bedrock/us.anthropic.claude-sonnet-4-6',
    'amazon-bedrock/global.anthropic.claude-sonnet-4-6':
      'amazon-bedrock/global.anthropic.claude-sonnet-4-6'
  })
})

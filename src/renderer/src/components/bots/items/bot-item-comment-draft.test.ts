// @vitest-environment happy-dom
import { useEffect, useSyncExternalStore } from 'react'
import { act, renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import { createBotItemPendingCommentsHook } from '../../../../../shared/bots/bot-item-pending-comments'
import { readNativeChatComposerDraft } from '../../native-chat/drafts/native-chat-composer-draft-store'
import { writeNativeChatDraftCache } from '../../native-chat/drafts/native-chat-draft-views'
import { botItemCommentDraftScope, returnBotItemCommentDraft } from './bot-item-comment-draft'

const usePendingComments = createBotItemPendingCommentsHook({ useEffect, useSyncExternalStore })
const bot = { id: 'agent', hostId: 'local' } as const

// A typed reply to a question the agent has since replaced: the host refuses it.
async function refusedReply(
  uid: string,
  typedSince: string
): Promise<{ box: string; kept: string[] }> {
  const scope = botItemCommentDraftScope(bot, uid)
  const hook = renderHook(() =>
    usePendingComments(uid, [], {
      post: () =>
        Promise.reject(Object.assign(new Error('new question'), { code: 'item_changed' })),
      failed: () => {},
      returnText: (text) => returnBotItemCommentDraft(bot, uid, text),
      refresh: () => {},
      requestIds: true,
      questionIds: true,
      plain: true
    })
  )
  await act(async () => {
    hook.result.current.send('the internal ones', [], null, 'e2')
    writeNativeChatDraftCache(scope, typedSince)
  })
  return {
    box: readNativeChatComposerDraft(scope).text,
    kept: hook.result.current.shown.map(
      (entry) => `${String(entry.event.data.text)}:${entry.failed}`
    )
  }
}

it('puts a refused reply back in an empty comment box', async () => {
  expect(await refusedReply('empty', '')).toEqual({ box: 'the internal ones', kept: [] })
})

it('keeps what the owner typed after sending, and the refused words as a failed comment', async () => {
  // The box can't take them without overwriting the new draft: they stay in Activity, not lost.
  expect(await refusedReply('typed', 'something else')).toEqual({
    box: 'something else',
    kept: ['the internal ones:true']
  })
})

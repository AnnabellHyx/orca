// Closing the Chat a bot's `/new` or agent change replaces. Once it is proven stopped its active
// Runs hand over to the replacement (or Home Chat), falling back to unbinding only if none exists.
import type { Bot } from '../../shared/bot-types'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import {
  closeStructuredAgentSessionChild,
  type StructuredAgentSessionCloseOutcome
} from '../runtime/agent-session/lifecycle/structured-agent-session-close'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { retireChatRuns } from '../runtime/orchestration/db/runs/retired-coordinator-runs'
import { botOfSession } from './bot-session-tabs'
import { handOverBotChatToHome } from './bot-side-chat-handover'

type Closed = Pick<StructuredAgentSessionCloseOutcome, 'stopped' | 'reason'>

async function finishBotChatHandover(
  runtime: OrcaRuntimeService,
  bot: Bot | null,
  sessionId: string,
  targetSessionId?: string
): Promise<void> {
  const chatTitle = bot
    ? (readAgentSessionRecordStore()?.getRecord(sessionId)?.conversationName ?? null)
    : null
  const handover = bot
    ? await handOverBotChatToHome(runtime, bot, {
        sessionIds: [sessionId],
        chatTitle,
        reason: targetSessionId ? 'replaced' : 'closed',
        ...(targetSessionId ? { targetSessionId } : {})
      })
    : null
  if (!handover?.handedOver) {
    retireChatRuns(runtime, sessionId)
  }
}

export async function closeReplacedBotChat(
  runtime: OrcaRuntimeService,
  sessionId: string,
  close: (
    sessionId: string,
    options: { runtime: OrcaRuntimeService; skipBotHandover?: boolean }
  ) => Promise<Closed> = closeStructuredAgentSessionChild,
  options: { deferRunHandover?: boolean; targetSessionId?: string } = {}
): Promise<Closed> {
  const bot = options.deferRunHandover ? null : botOfSession(runtime.bots, sessionId)
  const closed = await close(sessionId, { runtime, skipBotHandover: true })
  if (closed.stopped && !options.deferRunHandover) {
    await finishBotChatHandover(runtime, bot, sessionId, options.targetSessionId)
  }
  return closed
}

/** After `/new` or an agent change saves the new Home Chat, hand the old Home's Runs over to it. */
export const handOverReplacedBotChatRuns = async (
  runtime: OrcaRuntimeService,
  bot: Bot,
  replaced: string | null,
  nextSessionId: string
): Promise<void> => {
  if (replaced && replaced !== nextSessionId) {
    await finishBotChatHandover(runtime, bot, replaced, nextSessionId)
  }
}

export const runtimeBotChatReplacement = (runtime: OrcaRuntimeService) => ({
  closeChat: (id: string) =>
    closeReplacedBotChat(runtime, id, undefined, { deferRunHandover: true }),
  dropUnreadMail: async (bot: Bot, replaced: string | null, next?: string) => {
    await (next ? handOverReplacedBotChatRuns(runtime, bot, replaced, next) : undefined)
    await dropReplacedChatMail(runtime, bot.id, replaced)
  }
})

/** `/new` and an agent change alike: nothing reads the replaced Chat's unread mail again. */
export async function dropReplacedChatMail(
  runtime: OrcaRuntimeService,
  botId: string,
  replaced: string | null
): Promise<void> {
  if (replaced) {
    // Loaded here: the request outcomes reach bot groups, which open Chats through this module.
    const { dropUnreadBotRequests } =
      await import('../runtime/rpc/methods/orchestration/messaging/bot-request-outcome')
    await dropUnreadBotRequests(runtime, botId, 'new-chat', replaced)
  }
}

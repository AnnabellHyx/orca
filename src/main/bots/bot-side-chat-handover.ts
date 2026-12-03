// Side-chat close/delete/replace handover to Home Chat: reuses handOverCoordinatorChatRuns and
// orchestration mail so active Runs, open items, and linked waits keep custody.
import type { Automation } from '../../shared/types'
import type { Bot } from '../../shared/bot-types'
import {
  isOrcaSessionId,
  type OrcaSessionId
} from '../../shared/agent-session/identity/orca-session-address'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { canonicalOrcaSessionId } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import { handOverCoordinatorChatRuns } from '../runtime/orchestration/db/runs/run-coordinator-handover'
import { botOfSession } from './bot-session-tabs'
import {
  botSideChatRoot,
  collectCandidateOrcaIds,
  formatSideChatWorkLines,
  postSideChatNotice,
  readSideChatActiveWork,
  readSideChatRuns,
  resolveBotHomeNoticeTarget,
  resolveChatRoot,
  shortNoticeHash,
  sideChatLabel,
  sideChatSubjectName
} from './bot-side-chat-work'

export type BotChatHandoverReason = 'deleted' | 'closed' | 'replaced'
export type BotChatHandoverInput = {
  sessionIds: readonly string[]
  chatId?: string
  chatTitle?: string | null
  reason: BotChatHandoverReason
  /** Supplied on Home Chat replacement so handover never re-enters the bot chat lock. */
  targetSessionId?: string
}
export type BotChatHandoverResult = {
  handedOver: boolean
  targetSessionId: OrcaSessionId | null
  notified: boolean
}

const EMPTY: BotChatHandoverResult = { handedOver: false, targetSessionId: null, notified: false }
const suppressedBotHandovers = new Map<string, number>()

/** Suppresses side-chat handover for a bot being deleted so teardown never wakes Home Chat. */
export async function withoutBotHandover<T>(botId: string, fn: () => Promise<T>): Promise<T> {
  suppressedBotHandovers.set(botId, (suppressedBotHandovers.get(botId) ?? 0) + 1)
  try {
    return await fn()
  } finally {
    const next = (suppressedBotHandovers.get(botId) ?? 1) - 1
    void (next <= 0
      ? suppressedBotHandovers.delete(botId)
      : suppressedBotHandovers.set(botId, next))
  }
}

/** Captures a closing non-Home bot side chat before its surface retires and returns its handover callback. */
export function prepareClosingBotSideChatHandover(
  host: StructuredAgentSessionHost,
  sessionId: string,
  runtime:
    | Partial<Pick<OrcaRuntimeService, 'bots' | 'getOrchestrationDb' | 'lookAround'>>
    | undefined,
  skip?: boolean
): (() => Promise<unknown>) | null {
  if (skip || !runtime?.bots || typeof runtime.getOrchestrationDb !== 'function') {
    return null
  }
  const bot = botOfSession(runtime.bots, sessionId, host)
  const record = bot ? host.deps.store.getConversation(sessionId) : null
  const chatRoot = bot ? botSideChatRoot(bot, sessionId, runtime.lookAround, record) : null
  if (!bot || !chatRoot || suppressedBotHandovers.has(bot.id)) {
    return null
  }
  const chatTitle = record?.conversationName ?? null
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: full runtime is passed by production callers; handover guards optional collaborators.
  const fullRuntime = runtime as OrcaRuntimeService
  return () =>
    handOverBotChatToHome(fullRuntime, bot, {
      sessionIds: [sessionId],
      chatId: chatRoot,
      chatTitle,
      reason: 'closed'
    })
}

function findChatBoundAutomations(
  runtime: OrcaRuntimeService,
  botId: string,
  matchIds: ReadonlySet<string>
): Automation[] {
  return typeof runtime.listAutomations !== 'function'
    ? []
    : runtime
        .listAutomations()
        .filter(
          (a) =>
            a.enabled &&
            a.bot?.botId === botId &&
            a.bot.runsIn === 'chat' &&
            Boolean(a.bot.chat?.sessionId) &&
            matchIds.has(a.bot.chat!.sessionId)
        )
}

async function retargetChatBoundAutomations(
  runtime: OrcaRuntimeService,
  automations: readonly Automation[]
): Promise<{ id: string; name: string }[]> {
  for (const a of automations) {
    if (a.bot?.chat && !a.bot.chat.homeIfGone && typeof runtime.updateAutomation === 'function') {
      const { chat: _drop, ...nextBot } = a.bot
      await runtime.updateAutomation(a.id, { bot: nextBot }).catch((error: unknown) => {
        console.warn('[bots] could not retarget side-chat automation to Home Chat', a.id, error)
      })
    }
  }
  return automations.map(({ id, name }) => ({ id, name }))
}

export async function handOverBotChatToHome(
  runtime: OrcaRuntimeService,
  bot: Bot,
  input: BotChatHandoverInput
): Promise<BotChatHandoverResult> {
  if (suppressedBotHandovers.has(bot.id)) {
    return EMPTY
  }
  try {
    const fromIds = collectCandidateOrcaIds(input.sessionIds, input.chatId)
    const rawChatId = input.chatId ?? fromIds[0]
    const chatId = rawChatId ? resolveChatRoot(rawChatId) : undefined
    if (!chatId) {
      return EMPTY
    }
    const db = runtime.getOrchestrationDb()
    const matchedAutomations = findChatBoundAutomations(
      runtime,
      bot.id,
      new Set<string>([...fromIds, chatId])
    )
    const explicitTarget =
      input.targetSessionId !== undefined && isOrcaSessionId(input.targetSessionId)
        ? canonicalOrcaSessionId(input.targetSessionId)
        : null
    const moveRunsTo = (to: OrcaSessionId) =>
      fromIds.reduce(
        (moved, from) => (from !== to && handOverCoordinatorChatRuns(db, from, to)) || moved,
        false
      )
    // Read and transfer explicit-target replacement Runs synchronously before any await.
    const replacedSync = Boolean(explicitTarget && input.reason === 'replaced')
    const syncRuns = replacedSync ? readSideChatRuns(db, fromIds) : null
    const handedOverSync = replacedSync && explicitTarget ? moveRunsTo(explicitTarget) : false
    const work = syncRuns
      ? { ...syncRuns, items: [], totalItems: 0 }
      : await readSideChatActiveWork(runtime, db, bot.id, fromIds, chatId, {
          includeItems: input.reason !== 'replaced'
        })
    if (work.runIds.length === 0 && work.items.length === 0 && matchedAutomations.length === 0) {
      return EMPTY
    }
    const target =
      input.targetSessionId !== undefined
        ? explicitTarget
        : await resolveBotHomeNoticeTarget(runtime, bot)
    if (!target) {
      return EMPTY
    }
    if (input.reason !== 'replaced' && resolveChatRoot(target) === resolveChatRoot(chatId)) {
      return { handedOver: false, targetSessionId: target, notified: false }
    }
    const handedOver = replacedSync ? handedOverSync : moveRunsTo(target)
    const activeAutomations = await retargetChatBoundAutomations(runtime, matchedAutomations)
    if (!work.hasActiveRuns && work.items.length === 0 && activeAutomations.length === 0) {
      return { handedOver, targetSessionId: target, notified: false }
    }
    // Key on (bot, chat, target) so repeated close/delete attempts never emit duplicate custody notices.
    const noticeId = `msg_sidehandover_${shortNoticeHash([bot.id, chatId, target])}`
    if (db.getMessageById(noticeId)) {
      return { handedOver, targetSessionId: target, notified: false }
    }
    const sortedRunIds = [...work.runIds].sort()
    const sortedItemNumbers = work.items.map((item) => item.number).sort((a, b) => a - b)
    const label = sideChatLabel(chatId, input.chatTitle)
    const isReplaced = input.reason === 'replaced'
    const subject = isReplaced
      ? 'Inherited active work from replaced Home Chat'
      : `Side chat ${sideChatSubjectName(chatId, input.chatTitle)} ${input.reason === 'deleted' ? 'was deleted' : 'closed'}`
    const lead = isReplaced
      ? `Your previous Home Chat (${label}) was replaced. Its active orchestration Runs and chat-bound waits were handed over here.`
      : `Side chat ${label} was ${input.reason}. Orca handed its custody over to Home Chat, so worker reports, item mail, and linked waits now route here.`
    const workLines = formatSideChatWorkLines({
      items: work.items,
      totalItems: work.totalItems,
      workers: work.workers,
      automations: activeAutomations
    })
    if (work.hasActiveRuns && work.workers.length === 0) {
      workLines.push(
        `Handed over ${sortedRunIds.length} active ${sortedRunIds.length === 1 ? 'Run' : 'Runs'} with pending worker mail or questions.`
      )
    }
    postSideChatNotice(runtime, db, {
      id: noticeId,
      target,
      type: 'status',
      subject,
      body: [lead, ...workLines].join('\n'),
      payload: {
        sideChatHandover: chatId,
        botId: bot.id,
        reason: input.reason,
        runIds: sortedRunIds,
        dispatchIds: work.workers.map((w) => w.id),
        itemNumbers: sortedItemNumbers,
        automationIds: activeAutomations.map((a) => a.id)
      }
    })
    return { handedOver, targetSessionId: target, notified: true }
  } catch (error) {
    console.warn('[bots] could not hand over closed bot chat work to Home Chat', error)
    return EMPTY
  }
}

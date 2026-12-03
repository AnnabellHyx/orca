// Side-chat close/delete/replace handover to Home Chat: reuses handOverCoordinatorChatRuns and
// orchestration mail so active Runs, open items, and linked waits keep custody.
import { randomUUID } from 'node:crypto'
import type { Bot } from '../../shared/bot-types'
import {
  formatOrcaSessionAddress,
  isOrcaSessionId,
  type OrcaSessionId
} from '../../shared/agent-session/identity/orca-session-address'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { canonicalOrcaSessionId } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import { handOverCoordinatorChatRuns } from '../runtime/orchestration/db/runs/run-coordinator-handover'
import { botOfSession } from './bot-session-tabs'
import * as work from './bot-side-chat-work'

const EMPTY: { handedOver: boolean; targetSessionId: OrcaSessionId | null; notified: boolean } = {
  handedOver: false,
  targetSessionId: null,
  notified: false
}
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
  const chatRoot = bot ? work.botSideChatRoot(bot, sessionId, runtime.lookAround, record) : null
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

const findChatBoundAutomations = (
  runtime: OrcaRuntimeService,
  botId: string,
  matchIds: ReadonlySet<string>
) =>
  typeof runtime.listAutomations !== 'function'
    ? []
    : runtime
        .listAutomations()
        .filter(
          (a) =>
            a.bot?.botId === botId &&
            a.bot.runsIn === 'chat' &&
            Boolean(a.bot.chat?.sessionId && matchIds.has(a.bot.chat.sessionId))
        )

async function retargetChatBoundAutomations(
  runtime: OrcaRuntimeService,
  automations: ReturnType<typeof findChatBoundAutomations>
) {
  const entries = automations.flatMap((a) => {
    if (!a.bot?.chat || a.bot.chat.homeIfGone) {
      return []
    }
    const { chat: _drop, ...bot } = a.bot
    return [{ id: a.id, updates: { bot } }]
  })
  if (entries.length > 0 && typeof runtime.updateAutomations === 'function') {
    await runtime.updateAutomations(entries).catch((e: unknown) => {
      console.warn('[bots] could not retarget side-chat automations to Home Chat', e)
    })
  }
}

export async function handOverBotChatToHome(
  runtime: OrcaRuntimeService,
  bot: Bot,
  input: {
    sessionIds: readonly string[]
    chatId?: string
    chatTitle?: string | null
    reason: 'deleted' | 'closed' | 'replaced'
    targetSessionId?: string
  }
): Promise<{ handedOver: boolean; targetSessionId: OrcaSessionId | null; notified: boolean }> {
  if (suppressedBotHandovers.has(bot.id)) {
    return EMPTY
  }
  try {
    const fromIds = work.collectCandidateOrcaIds(input.sessionIds, input.chatId)
    const rawChatId = input.chatId ?? fromIds[0]
    const chatId = rawChatId ? work.resolveChatRoot(rawChatId) : undefined
    if (!chatId) {
      return EMPTY
    }
    const db = runtime.getOrchestrationDb()
    const matchIds = new Set<string>([...fromIds, chatId])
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
    const syncRuns = replacedSync ? work.readSideChatRuns(db, fromIds) : null
    const handedOverSync = replacedSync && explicitTarget ? moveRunsTo(explicitTarget) : false
    const active = syncRuns
      ? { ...syncRuns, items: [], totalItems: 0 }
      : await work.readSideChatActiveWork(runtime, db, bot.id, fromIds, chatId, {
          includeItems: input.reason !== 'replaced'
        })
    const initialAutomations = findChatBoundAutomations(runtime, bot.id, matchIds)
    const hasEnabledAutomation = initialAutomations.some((a) => a.enabled)
    if (active.runIds.length === 0 && active.items.length === 0 && !hasEnabledAutomation) {
      // Still retarget paused chat-bound automations without waking or notifying Home Chat.
      if (initialAutomations.length > 0) {
        await retargetChatBoundAutomations(runtime, initialAutomations)
      }
      return EMPTY
    }
    const target =
      input.targetSessionId !== undefined
        ? explicitTarget
        : await work.resolveBotHomeNoticeTarget(runtime, bot)
    if (!target) {
      return EMPTY
    }
    if (
      input.reason !== 'replaced' &&
      work.resolveChatRoot(target) === work.resolveChatRoot(chatId)
    ) {
      return { handedOver: false, targetSessionId: target, notified: false }
    }
    // Re-read automations synchronously after awaits so concurrent edits are preserved, and commit
    // Run transfer + custody notice synchronously before awaiting the single automation batch flush.
    const matchedAutomations = findChatBoundAutomations(runtime, bot.id, matchIds)
    const activeAutomations = matchedAutomations
      .filter((a) => a.enabled)
      .map(({ id, name }) => ({ id, name }))
    const handedOver = replacedSync ? handedOverSync : moveRunsTo(target)
    const to = formatOrcaSessionAddress(target)
    let notified = false
    if (
      (active.hasActiveRuns || active.items.length > 0 || activeAutomations.length > 0) &&
      !work.hasUnreadSideChatNotice(db, to, 'sideChatHandover', chatId)
    ) {
      const sortedRunIds = [...active.runIds].sort()
      const label = work.sideChatLabel(chatId, input.chatTitle)
      const isReplaced = input.reason === 'replaced'
      const workLines = work.formatSideChatWorkLines({ ...active, automations: activeAutomations })
      if (active.hasActiveRuns && active.workers.length === 0) {
        workLines.push(
          `Handed over ${sortedRunIds.length} active ${sortedRunIds.length === 1 ? 'Run' : 'Runs'} with pending worker mail or questions.`
        )
      }
      work.postSideChatNotice(runtime, db, {
        id: `msg_sidehandover_${randomUUID()}`,
        target,
        type: 'status',
        subject: isReplaced
          ? 'Inherited active work from replaced Home Chat'
          : `Side chat ${work.sideChatSubjectName(chatId, input.chatTitle)} ${input.reason === 'deleted' ? 'was deleted' : 'closed'}`,
        body: [
          isReplaced
            ? `Your previous Home Chat (${label}) was replaced. Its active orchestration Runs and chat-bound waits were handed over here.`
            : `Side chat ${label} was ${input.reason}. Orca handed its custody over to Home Chat, so worker reports, item mail, and linked waits now route here.`,
          ...workLines
        ].join('\n'),
        payload: {
          sideChatHandover: chatId,
          botId: bot.id,
          reason: input.reason,
          runIds: sortedRunIds,
          dispatchIds: active.workers.map((w) => w.id),
          itemNumbers: active.items.map((item) => item.number).sort((a, b) => a - b),
          automationIds: activeAutomations.map((a) => a.id)
        }
      })
      notified = true
    }
    await retargetChatBoundAutomations(runtime, matchedAutomations)
    return { handedOver, targetSessionId: target, notified }
  } catch (error) {
    console.warn('[bots] could not hand over closed bot chat work to Home Chat', error)
    return EMPTY
  }
}

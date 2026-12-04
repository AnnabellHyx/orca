// Side-chat close/delete/replace handover and unrecovered turn-failure alerts to Home Chat.
import { randomUUID } from 'node:crypto'
import type { Bot } from '../../shared/bot-types'
import {
  isOrcaSessionId,
  type OrcaSessionId
} from '../../shared/agent-session/identity/orca-session-address'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { StructuredAgentSessionRequestFailure } from '../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { canonicalOrcaSessionId } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { handOverCoordinatorChatRuns } from '../runtime/orchestration/db/runs/run-coordinator-handover'
import {
  isSenderOwnRejection,
  type ChatRequestError
} from '../runtime/orchestration/workers/turn-stops/chat-worker-error-words'
import { readChatWorkerUsageLimit } from '../runtime/orchestration/workers/turn-stops/chat-worker-usage-limit-read'
import { botOfSession } from './bot-session-tabs'
import * as work from './bot-side-chat-work'

const EMPTY = { handedOver: false, targetSessionId: null, notified: false } as const
const suppressedBotHandovers = new Map<string, number>()
const itemNumbers = (items: readonly { number: number }[]) =>
  items.map((i) => i.number).sort((a, b) => a - b)

/** Suppresses side-chat handover for a bot being deleted so teardown never wakes Home Chat. */
export async function withoutBotHandover<T>(botId: string, fn: () => Promise<T>): Promise<T> {
  suppressedBotHandovers.set(botId, (suppressedBotHandovers.get(botId) ?? 0) + 1)
  try {
    return await fn()
  } finally {
    const n = (suppressedBotHandovers.get(botId) ?? 1) - 1
    void (n <= 0 ? suppressedBotHandovers.delete(botId) : suppressedBotHandovers.set(botId, n))
  }
}

/** Captures a closing non-Home bot side chat before its surface retires and returns its handover callback. */
export function prepareClosingBotSideChatHandover(
  host: StructuredAgentSessionHost,
  sessionId: string,
  runtime?: Partial<Pick<OrcaRuntimeService, 'bots' | 'getOrchestrationDb' | 'lookAround'>>,
  skip?: boolean
): (() => Promise<unknown>) | null {
  const bot =
    !skip && runtime?.bots && typeof runtime.getOrchestrationDb === 'function'
      ? botOfSession(runtime.bots, sessionId, host)
      : null
  const record = bot ? host.deps.store.getConversation(sessionId) : null
  const chatId = bot ? work.botSideChatRoot(bot, sessionId, runtime!.lookAround, record) : null
  if (!bot || !chatId || suppressedBotHandovers.has(bot.id)) {
    return null
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: full runtime is passed by production callers; handover guards optional collaborators.
  const full = runtime as OrcaRuntimeService
  const chatTitle = record?.conversationName ?? null
  return () =>
    handOverBotChatToHome(full, bot, {
      sessionIds: [sessionId],
      chatId,
      chatTitle,
      reason: 'closed'
    })
}

const findChatBoundAutomations = (
  runtime: OrcaRuntimeService,
  botId: string,
  matchIds: ReadonlySet<string>
) =>
  runtime
    .listAutomations?.()
    .filter(
      (a) =>
        a.bot?.botId === botId &&
        a.bot.runsIn === 'chat' &&
        Boolean(a.bot.chat?.sessionId && matchIds.has(a.bot.chat.sessionId))
    ) ?? []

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
  if (entries.length > 0) {
    await runtime
      .updateAutomations?.(entries)
      .catch((e: unknown) => console.warn('[bots] could not retarget side-chat automations', e))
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
    const chatId = input.chatId ? work.resolveChatRoot(input.chatId) : (fromIds[0] ?? '')
    if (!chatId) {
      return EMPTY
    }
    const db = runtime.getOrchestrationDb()
    const matchIds = new Set<string>([...fromIds, chatId])
    const explicit =
      input.targetSessionId && isOrcaSessionId(input.targetSessionId)
        ? canonicalOrcaSessionId(input.targetSessionId)
        : null
    const moveRuns = (to: OrcaSessionId, finishedRunIds: readonly string[]) => {
      work.unbindFinishedRuns(db, finishedRunIds)
      return fromIds.filter((f) => f !== to && handOverCoordinatorChatRuns(db, f, to)).length > 0
    }
    // Read and transfer active explicit-target replacement Runs synchronously before any await.
    const syncRuns =
      explicit && input.reason === 'replaced' ? work.readSideChatRuns(db, fromIds) : null
    const handedOverSync = Boolean(
      explicit && syncRuns?.hasActiveRuns && moveRuns(explicit, syncRuns.finishedRunIds)
    )
    const active = syncRuns
      ? { ...syncRuns, items: [], totalItems: 0 }
      : await work.readSideChatActiveWork(runtime, db, bot.id, fromIds, chatId, {
          includeItems: input.reason !== 'replaced'
        })
    const autos = findChatBoundAutomations(runtime, bot.id, matchIds)
    if (!active.hasActiveRuns && !active.items.length && !autos.some((a) => a.enabled)) {
      await retargetChatBoundAutomations(runtime, autos)
      return EMPTY
    }
    const target =
      input.targetSessionId !== undefined
        ? explicit
        : await work.resolveBotHomeNoticeTarget(runtime, bot)
    if (!target || (input.reason !== 'replaced' && work.resolveChatRoot(target) === chatId)) {
      return { handedOver: false, targetSessionId: target, notified: false }
    }
    const matched = syncRuns ? autos : findChatBoundAutomations(runtime, bot.id, matchIds)
    const activeAutos = matched.filter((a) => a.enabled)
    const handedOver = syncRuns
      ? handedOverSync
      : active.hasActiveRuns && moveRuns(target, active.finishedRunIds)
    const shouldNotify =
      (active.hasActiveRuns || active.items.length > 0 || activeAutos.length > 0) &&
      !work.hasUnreadSideChatNotice(db, target, 'sideChatHandover', chatId)
    if (shouldNotify) {
      const runIds = [...active.runIds].sort()
      const { label, subject: name } = work.sideChatNames(chatId, input.chatTitle)
      const isReplaced = input.reason === 'replaced'
      work.postSideChatNotice(runtime, db, {
        id: `msg_sidehandover_${randomUUID()}`,
        target,
        type: 'status',
        subject: isReplaced
          ? 'Inherited active work from replaced Home Chat'
          : `Side chat ${name} ${input.reason === 'deleted' ? 'was deleted' : 'closed'}`,
        body: [
          isReplaced
            ? `Your previous Home Chat (${label}) was replaced. Its active orchestration Runs and chat-bound waits were handed over here.`
            : `Side chat ${label} was ${input.reason}. Orca handed its custody over to Home Chat, so worker reports, item mail, and linked waits now route here.`,
          ...work.formatSideChatWorkLines(
            { ...active, automations: activeAutos },
            `Handed over ${runIds.length} active ${runIds.length === 1 ? 'Run' : 'Runs'} with pending worker mail or questions.`
          )
        ].join('\n'),
        payload: {
          sideChatHandover: chatId,
          botId: bot.id,
          reason: input.reason,
          runIds,
          dispatchIds: active.workers.map((w) => w.id),
          itemNumbers: itemNumbers(active.items),
          automationIds: activeAutos.map((a) => a.id)
        }
      })
    }
    await retargetChatBoundAutomations(runtime, matched)
    return { handedOver, targetSessionId: target, notified: shouldNotify }
  } catch (error) {
    console.warn('[bots] could not hand over closed bot chat work to Home Chat', error)
    return EMPTY
  }
}

/** Notifies Home Chat once when a bot side chat holding active work hits an unrecovered turn failure. */
export async function notifySideChatTurnFailure(
  runtime: OrcaRuntimeService,
  bot: Bot,
  failure: StructuredAgentSessionRequestFailure,
  detail: { error: ChatRequestError | null; why: 'failed' | 'failed-continues'; reason?: string }
): Promise<boolean> {
  try {
    const err = detail.error
    if (
      !err ||
      detail.why === 'failed-continues' ||
      err.kind === 'providerRetrying' ||
      isSenderOwnRejection(err)
    ) {
      return false
    }
    const store = readAgentSessionRecordStore()
    const record = store?.getRecord(failure.sessionId) ?? null
    const chatRoot = work.botSideChatRoot(bot, failure.sessionId, runtime.lookAround, record)
    if (
      !chatRoot ||
      (err.kind === 'usageLimitReached' &&
        failure.kind === 'turn' &&
        (await readChatWorkerUsageLimit(failure.sessionId, failure.id))?.continues)
    ) {
      return false
    }
    const db = runtime.getOrchestrationDb()
    const fromIds = work.collectCandidateOrcaIds([failure.sessionId], chatRoot)
    const active = await work.readSideChatActiveWork(runtime, db, bot.id, fromIds, chatRoot, {
      includeItems: true,
      includeCreatedDispatches: true
    })
    const home =
      active.hasActiveRuns || active.items.length > 0
        ? await work.resolveBotHomeNoticeTarget(runtime, bot)
        : null
    const noticeId = `msg_sidefail_${chatRoot.slice(0, 8)}_${failure.kind}_${failure.id}`
    if (
      !home ||
      work.resolveChatRoot(home) === chatRoot ||
      db.getMessageById(noticeId) ||
      work.hasUnreadSideChatNotice(db, home, 'sideChatFailure', chatRoot)
    ) {
      return false
    }
    const title = (record ?? store?.getRecord(chatRoot))?.conversationName ?? null
    const { label, subject } = work.sideChatNames(chatRoot, title)
    const reasonText = work.cleanInlineText(detail.reason, 500)
    work.postSideChatNotice(runtime, db, {
      id: noticeId,
      target: home,
      type: 'escalation',
      subject: `Side chat ${subject} failed a turn`,
      body: [
        `Side chat ${label} failed a turn while holding active work and did not auto-recover.`,
        ...(reasonText ? [`Error: ${reasonText}`] : []),
        ...work.formatSideChatWorkLines(
          active,
          'This side chat still holds active Run mail or pending worker questions.'
        ),
        'Check or retry that side chat, or take over its active items and workers from Home Chat.'
      ].join('\n'),
      payload: {
        sideChatFailure: chatRoot,
        botId: bot.id,
        requestId: failure.id,
        failureKind: err.kind,
        itemNumbers: itemNumbers(active.items),
        dispatchIds: active.workers.map((w) => w.id)
      }
    })
    return true
  } catch (error) {
    console.warn('[bots] could not notify Home Chat of side-chat turn failure', error)
    return false
  }
}

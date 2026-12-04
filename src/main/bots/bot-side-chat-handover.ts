// Side-chat close/delete/replace handover and unrecovered turn-failure alerts to Home Chat.
import { randomUUID } from 'node:crypto'
import type { Bot } from '../../shared/bot-types'
import type { OrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionRequestFailure } from '../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { handOverCoordinatorChatRuns } from '../runtime/orchestration/db/runs/run-coordinator-handover'
import {
  isSenderOwnRejection,
  type ChatRequestError
} from '../runtime/orchestration/workers/turn-stops/chat-worker-error-words'
import { botOfSession } from './bot-session-tabs'
import * as work from './bot-side-chat-work'

const EMPTY = { handedOver: false, targetSessionId: null, notified: false } as const
const suppressedBotHandovers = new Map<string, number>()
const itemNumbers = (items: readonly { number: number }[]) =>
  items.map((i) => i.number).sort((a, b) => a - b)

export const isBotHandoverSuppressed = (botId: string): boolean => suppressedBotHandovers.has(botId)

export async function withoutBotHandover<T>(botId: string, fn: () => Promise<T>): Promise<T> {
  suppressedBotHandovers.set(botId, (suppressedBotHandovers.get(botId) ?? 0) + 1)
  try {
    return await fn()
  } finally {
    const n = (suppressedBotHandovers.get(botId) ?? 1) - 1
    void (n <= 0 ? suppressedBotHandovers.delete(botId) : suppressedBotHandovers.set(botId, n))
  }
}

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

const chatAutomations = (rt: OrcaRuntimeService, botId: string, ids: ReadonlySet<string>) =>
  rt
    .listAutomations?.()
    .filter(
      (a) =>
        a.bot?.botId === botId &&
        a.bot.runsIn === 'chat' &&
        Boolean(a.bot.chat?.sessionId && ids.has(a.bot.chat.sessionId))
    ) ?? []

async function retargetChatBoundAutomations(
  rt: OrcaRuntimeService,
  autos: ReturnType<typeof chatAutomations>
) {
  const entries = autos.flatMap((a) => {
    if (!a.bot?.chat || a.bot.chat.homeIfGone) {
      return []
    }
    const { chat: _drop, ...bot } = a.bot
    return [{ id: a.id, updates: { bot } }]
  })
  if (entries.length) {
    await rt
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
    const { reason, chatTitle, targetSessionId } = input
    const isReplaced = reason === 'replaced'
    const fromIds = work.collectCandidateOrcaIds(input.sessionIds, input.chatId)
    const chatId = input.chatId ? work.resolveChatRoot(input.chatId) : (fromIds[0] ?? '')
    if (!chatId) {
      return EMPTY
    }
    const db = runtime.getOrchestrationDb()
    const matchIds = new Set<string>([...fromIds, chatId])
    const explicit = work.toOrcaId(targetSessionId)
    const moveRuns = (to: OrcaSessionId) =>
      fromIds.filter((f) => f !== to && handOverCoordinatorChatRuns(db, f, to)).length > 0
    const syncRuns = explicit && isReplaced ? work.readSideChatRuns(db, fromIds) : null
    if (syncRuns) {
      work.unbindFinishedRuns(db, syncRuns.finishedRunIds, fromIds)
    }
    const handedOverSync = Boolean(explicit && syncRuns?.hasActiveRuns && moveRuns(explicit))
    const active = syncRuns
      ? { ...syncRuns, items: [], totalItems: 0 }
      : await work.readSideChatActiveWork(runtime, bot.id, fromIds, chatId, !isReplaced)
    const isHome = bot.chatSessionId && work.resolveChatRoot(bot.chatSessionId) === chatId
    if (!syncRuns && (isReplaced || !isHome)) {
      work.unbindFinishedRuns(db, active.finishedRunIds, fromIds)
    }
    const autos = chatAutomations(runtime, bot.id, matchIds)
    if (!active.hasActiveRuns && !active.items.length && !autos.some((a) => a.enabled)) {
      await retargetChatBoundAutomations(runtime, autos)
      return EMPTY
    }
    const target =
      targetSessionId !== undefined
        ? explicit
        : await work.resolveBotHomeNoticeTarget(runtime, bot).catch(() => null)
    if (!target || (!isReplaced && work.resolveChatRoot(target) === chatId)) {
      await (!target && (isReplaced || !isHome)
        ? retargetChatBoundAutomations(runtime, autos)
        : undefined)
      return { handedOver: false, targetSessionId: target, notified: false }
    }
    const matched = syncRuns ? autos : chatAutomations(runtime, bot.id, matchIds)
    const activeAutos = matched.filter((a) => a.enabled)
    const handedOver = syncRuns ? handedOverSync : active.hasActiveRuns && moveRuns(target)
    const shouldNotify =
      (active.hasActiveRuns || active.items.length > 0 || activeAutos.length > 0) &&
      !work.hasUnreadSideChatNotice(db, target, 'sideChatHandover', chatId)
    if (shouldNotify) {
      const runIds = [...active.runIds].sort()
      const { label, subject: name } = work.sideChatNames(chatId, chatTitle)
      work.postSideChatNotice(runtime, {
        id: `msg_sidehandover_${randomUUID()}`,
        target,
        type: 'status',
        subject: isReplaced
          ? 'Inherited active work from replaced Home Chat'
          : `Side chat ${name} ${reason === 'deleted' ? 'was deleted' : 'closed'}`,
        body: [
          isReplaced
            ? `Your previous Home Chat (${label}) was replaced. Its active orchestration Runs and chat-bound waits were handed over here.`
            : `Side chat ${label} was ${reason}. Orca handed its custody over to Home Chat, so worker reports, item mail, and linked waits now route here.`,
          ...work.formatSideChatWorkLines(
            { ...active, automations: activeAutos },
            `Handed over ${runIds.length} active ${runIds.length === 1 ? 'Run' : 'Runs'} with pending worker mail or questions.`
          )
        ].join('\n'),
        payload: {
          sideChatHandover: chatId,
          botId: bot.id,
          reason,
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

async function isFailureUnrecovered(
  { sessionId, kind, id }: StructuredAgentSessionRequestFailure,
  err: ChatRequestError
): Promise<boolean> {
  const host = getStructuredAgentSessionHost()
  const s = host?.readStatusSummary?.(sessionId)
  const isTurn = kind === 'turn'
  if (s?.status === 'working' || (isTurn && s?.turnOutcome && s.turnOutcome !== 'failure')) {
    return false
  }
  if (err.kind !== 'usageLimitReached' || !isTurn) {
    return true
  }
  const [state, disp] = host
    ? await Promise.all([
        host.readUsageLimitContinue(sessionId).catch(() => undefined),
        host.usageLimitContinue.disposition(sessionId, id).catch(() => 'ambiguous' as const)
      ])
    : [undefined, 'ambiguous' as const]
  return (
    disp === 'ended' &&
    (state?.turnItemId === id || (!state && s?.status === 'idle' && s.turnOutcome === 'failure'))
  )
}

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
    const { sessionId, kind, id } = failure
    const store = readAgentSessionRecordStore()
    const record = store?.getRecord(sessionId) ?? null
    const chatRoot = work.botSideChatRoot(bot, sessionId, runtime.lookAround, record)
    const db = chatRoot ? runtime.getOrchestrationDb() : null
    const noticeId = chatRoot ? `msg_sidefail_${chatRoot.slice(0, 8)}_${kind}_${id}` : ''
    const knownHome = work.toOrcaId(bot.chatSessionId)
    if (
      !chatRoot ||
      !db ||
      db.getMessageById(noticeId) ||
      (knownHome && work.hasUnreadSideChatNotice(db, knownHome, 'sideChatFailure', chatRoot)) ||
      !(await isFailureUnrecovered(failure, err))
    ) {
      return false
    }
    const fromIds = work.collectCandidateOrcaIds([sessionId], chatRoot)
    const active = await work.readSideChatActiveWork(runtime, bot.id, fromIds, chatRoot, true, true)
    const home =
      active.hasActiveRuns || active.items.length
        ? await work.resolveBotHomeNoticeTarget(runtime, bot)
        : null
    if (
      !home ||
      work.resolveChatRoot(home) === chatRoot ||
      db.getMessageById(noticeId) ||
      work.hasUnreadSideChatNotice(db, home, 'sideChatFailure', chatRoot) ||
      !(await isFailureUnrecovered(failure, err))
    ) {
      return false
    }
    const { label, subject } = work.sideChatNames(
      chatRoot,
      (record ?? store?.getRecord(chatRoot))?.conversationName ?? null
    )
    const reasonText = work.cleanInlineText(detail.reason, 500)
    work.postSideChatNotice(runtime, {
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
        requestId: id,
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

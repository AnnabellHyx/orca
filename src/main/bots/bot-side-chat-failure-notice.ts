// Notifies Home Chat once when a non-Home bot side chat hits an unrecovered turn failure while
// holding active work; stays completely silent on normal auto-resuming usage-limit pauses.
import type { Bot } from '../../shared/bot-types'
import { BOT_SIDE_CHAT_NOTICE_SENDER } from '../../shared/bots/bot-side-chat-notice-sender'
import { formatOrcaSessionAddress } from '../../shared/agent-session/identity/orca-session-address'
import type { StructuredAgentSessionRequestFailure } from '../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import {
  isSenderOwnRejection,
  type ChatRequestError
} from '../runtime/orchestration/workers/turn-stops/chat-worker-error-words'
import { readChatWorkerUsageLimit } from '../runtime/orchestration/workers/turn-stops/chat-worker-usage-limit-read'
import {
  botSideChatRoot,
  cleanInlineText,
  collectCandidateOrcaIds,
  formatSideChatWorkLines,
  postSideChatNotice,
  readSideChatActiveWork,
  resolveBotHomeNoticeTarget,
  resolveChatRoot,
  shortNoticeHash,
  sideChatLabel
} from './bot-side-chat-work'

const REASON_MAX_CHARS = 500

function hasUnreadSideChatFailureNotice(
  db: OrchestrationDb,
  toHandle: string,
  chatRoot: string
): boolean {
  return (
    db.db
      .prepare(
        `SELECT 1 FROM messages
         WHERE to_handle = ? AND from_handle = ? AND read = 0
           AND json_valid(payload) AND json_extract(payload, '$.sideChatFailure') = ? LIMIT 1`
      )
      .get(toHandle, BOT_SIDE_CHAT_NOTICE_SENDER, chatRoot) !== undefined
  )
}

export async function notifySideChatTurnFailure(
  runtime: OrcaRuntimeService,
  bot: Bot,
  failure: StructuredAgentSessionRequestFailure,
  detail: { error: ChatRequestError | null; why: 'failed' | 'failed-continues'; reason?: string }
): Promise<boolean> {
  try {
    if (
      detail.why === 'failed-continues' ||
      detail.error?.kind === 'providerRetrying' ||
      isSenderOwnRejection(detail.error)
    ) {
      return false
    }
    const store = readAgentSessionRecordStore()
    const record = store?.getRecord(failure.sessionId) ?? null
    const chatRoot = botSideChatRoot(bot, failure.sessionId, runtime.lookAround, record)
    if (!chatRoot) {
      return false
    }
    // Usage-limit holds waiting for account room or an unknown reset still auto-continue even when
    // readUsageLimitContinue returns undefined; check disposition so quota waits stay silent.
    if (detail.error?.kind === 'usageLimitReached' && failure.kind === 'turn') {
      if ((await readChatWorkerUsageLimit(failure.sessionId, failure.id))?.continues) {
        return false
      }
    }
    const db = runtime.getOrchestrationDb()
    const fromIds = collectCandidateOrcaIds([failure.sessionId], chatRoot)
    const work = await readSideChatActiveWork(runtime, db, bot.id, fromIds, chatRoot, {
      includeItems: true,
      includeCreatedDispatches: true
    })
    if (!work.hasActiveRuns && work.items.length === 0) {
      return false
    }
    const home = await resolveBotHomeNoticeTarget(runtime, bot)
    if (!home || resolveChatRoot(home) === chatRoot) {
      return false
    }
    const to = formatOrcaSessionAddress(home)
    const noticeId = `msg_sidefail_${shortNoticeHash([bot.id, chatRoot, failure.kind, failure.id])}`
    if (db.getMessageById(noticeId) || hasUnreadSideChatFailureNotice(db, to, chatRoot)) {
      return false
    }
    const title = (record ?? store?.getRecord(chatRoot))?.conversationName ?? null
    const subjectTitle = cleanInlineText(title, 50)
    const subject = subjectTitle
      ? `Side chat "${subjectTitle}" failed a turn`
      : `Side chat ${chatRoot.slice(0, 8)} failed a turn`
    const reasonText = cleanInlineText(detail.reason, REASON_MAX_CHARS)
    const workLines = formatSideChatWorkLines({
      items: work.items,
      totalItems: work.totalItems,
      workers: work.workers
    })
    if (work.hasActiveRuns && work.workers.length === 0) {
      workLines.push('This side chat still holds active Run mail or pending worker questions.')
    }
    postSideChatNotice(runtime, db, {
      id: noticeId,
      target: home,
      type: 'escalation',
      subject,
      body: [
        `Side chat ${sideChatLabel(chatRoot, title)} failed a turn while holding active work and did not auto-recover.`,
        ...(reasonText ? [`Error: ${reasonText}`] : []),
        ...workLines,
        'Check or retry that side chat, or take over its active items and workers from Home Chat.'
      ].join('\n'),
      payload: {
        sideChatFailure: chatRoot,
        botId: bot.id,
        requestId: failure.id,
        failureKind: detail.error?.kind ?? null,
        itemNumbers: work.items.map((item) => item.number).sort((a, b) => a - b),
        dispatchIds: work.workers.map((worker) => worker.id)
      }
    })
    return true
  } catch (error) {
    console.warn('[bots] could not notify Home Chat of side-chat turn failure', error)
    return false
  }
}

// Shared active-work reads and notice helpers for bot side-chat handover and failure alerts.
import { createHash } from 'node:crypto'
import type { Bot } from '../../shared/bot-types'
import type { BotItemStatus } from '../../shared/bots/bot-items'
import { BOT_SIDE_CHAT_NOTICE_SENDER } from '../../shared/bots/bot-side-chat-notice-sender'
import {
  formatOrcaSessionAddress,
  isOrcaSessionId,
  type OrcaSessionId
} from '../../shared/agent-session/identity/orca-session-address'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { canonicalOrcaSessionId } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { isBotBackgroundRun, type BotBackgroundRuns } from './bot-background-run-records'
import type { BotItemRecord } from './bot-items-schema'

const NOTICE_LIMIT = 10
const TITLE_MAX = 80
const itemStatusLabel = (status: BotItemStatus): string =>
  status === 'working' ? 'in progress' : status.replace('_', ' ')

export type ActiveDispatchSummary = { id: string; title: string | null }

export const shortNoticeHash = (parts: readonly unknown[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)

export function cleanInlineText(text: string | null | undefined, maxChars: number): string | null {
  const cleaned = text?.replace(/\s+/g, ' ').trim()
  return !cleaned
    ? null
    : cleaned.length > maxChars
      ? `${cleaned.slice(0, maxChars - 1)}…`
      : cleaned
}

export const sideChatLabel = (chatId: string, chatTitle: string | null | undefined): string => {
  const title = cleanInlineText(chatTitle, TITLE_MAX)
  return title ? `"${title}" (chat:${chatId})` : `chat:${chatId}`
}

export const sideChatSubjectName = (chatId: string, chatTitle: string | null | undefined): string =>
  cleanInlineText(chatTitle, 50) ? `"${cleanInlineText(chatTitle, 50)}"` : chatId.slice(0, 8)

export const resolveChatRoot = (sessionId: string): string =>
  isOrcaSessionId(sessionId) ? canonicalOrcaSessionId(sessionId) : sessionId

export function collectCandidateOrcaIds(
  sessionIds: readonly string[],
  chatId?: string
): OrcaSessionId[] {
  const ids = new Set<OrcaSessionId>()
  for (const raw of chatId ? [...sessionIds, chatId] : sessionIds) {
    if (isOrcaSessionId(raw)) {
      ids.add(raw)
      ids.add(canonicalOrcaSessionId(raw))
    }
  }
  return [...ids]
}

function queryActiveDispatches(
  db: OrchestrationDb,
  column: 'run_id' | 'creator_orca_session_id',
  values: readonly string[]
): ActiveDispatchSummary[] {
  if (values.length === 0) {
    return []
  }
  const arg = JSON.stringify(values)
  const rows = db.db
    .prepare(
      `SELECT d.id AS id, t.display_name, t.task_title FROM dispatch_contexts d
       LEFT JOIN tasks t ON t.id = d.task_id AND t.run_id = d.run_id
       WHERE d.${column} IN (SELECT value FROM json_each(?)) AND d.status IN ('pending', 'dispatched')
       UNION ALL
       SELECT rd.dispatch_id AS id, t.display_name, t.task_title FROM remote_dispatches rd
       LEFT JOIN tasks t ON t.id = rd.task_id AND t.run_id = rd.run_id
       WHERE rd.${column} IN (SELECT value FROM json_each(?))
         AND rd.status IN ('pending', 'dispatched') AND rd.task_settled_here = 0
       LIMIT ?`
    )
    .all(arg, arg, NOTICE_LIMIT)
  return rows.flatMap((row): ActiveDispatchSummary[] => {
    if (typeof row !== 'object' || row === null || !('id' in row) || typeof row.id !== 'string') {
      return []
    }
    const pick = (k: 'display_name' | 'task_title') =>
      k in row && typeof row[k] === 'string' ? row[k].trim() : ''
    return [
      {
        id: row.id,
        title: cleanInlineText(pick('display_name') || pick('task_title') || null, TITLE_MAX)
      }
    ]
  })
}

function hasPendingRunActivity(
  db: OrchestrationDb,
  runIds: readonly string[],
  sessionIds: readonly string[]
): boolean {
  if (runIds.length > 0) {
    const runRow = db.db
      .prepare(
        `SELECT 1 FROM messages WHERE to_handle IN (SELECT value FROM json_each(?)) AND read = 0 AND delivery_contract = 'current_delivery'
         UNION ALL SELECT 1 FROM question_threads WHERE run_id IN (SELECT value FROM json_each(?)) AND status = 'pending' LIMIT 1`
      )
      .get(JSON.stringify(runIds.map((id) => `run:${id}`)), JSON.stringify(runIds))
    if (runRow !== undefined) {
      return true
    }
  }
  if (sessionIds.length === 0) {
    return false
  }
  const takenBy = JSON.stringify(sessionIds.map((id) => `session:${id}`))
  return (
    db.db
      .prepare(
        `SELECT 1 FROM bot_requests WHERE taken_by IN (SELECT value FROM json_each(?)) AND awaiting = 1
         UNION ALL SELECT 1 FROM remote_owned_questions WHERE taken_by IN (SELECT value FROM json_each(?)) AND awaiting = 1 LIMIT 1`
      )
      .get(takenBy, takenBy) !== undefined
  )
}

/** Synchronously reads Runs and active local/remote workers bound to a side chat. */
export function readSideChatRuns(
  db: OrchestrationDb,
  fromIds: readonly OrcaSessionId[],
  includeCreated = false
) {
  const runIds = [
    ...new Set(
      fromIds.flatMap((orcaSessionId) =>
        db
          .runsBoundToCoordinator({ orcaSessionId, paneKey: null, terminalHandle: null })
          .map((r) => r.id)
      )
    )
  ]
  const workersById = new Map<string, ActiveDispatchSummary>()
  for (const w of [
    ...queryActiveDispatches(db, 'run_id', runIds),
    ...(includeCreated ? queryActiveDispatches(db, 'creator_orca_session_id', fromIds) : [])
  ]) {
    workersById.set(w.id, workersById.get(w.id) ?? w)
  }
  const workers = [...workersById.values()].slice(0, NOTICE_LIMIT)
  return {
    runIds,
    workers,
    hasActiveRuns:
      workers.length > 0 || hasPendingRunActivity(db, runIds, includeCreated ? fromIds : [])
  }
}

/** Reads Runs, active workers, and open items owned by a side chat without scanning closed history. */
export async function readSideChatActiveWork(
  runtime: Pick<OrcaRuntimeService, 'botItems'>,
  db: OrchestrationDb,
  botId: string,
  fromIds: readonly OrcaSessionId[],
  chatId: string,
  options: { includeItems: boolean; includeCreatedDispatches?: boolean }
) {
  const runs = readSideChatRuns(db, fromIds, options.includeCreatedDispatches)
  if (!options.includeItems) {
    return { ...runs, items: [], totalItems: 0 }
  }
  const store = await runtime.botItems?.existingStore?.().catch(() => null)
  const listed = store
    ? await store
        .openInChats(botId, [...new Set([...fromIds, chatId])], NOTICE_LIMIT)
        .catch(() => null)
    : null
  return { ...runs, items: listed?.items ?? [], totalItems: listed?.total ?? 0 }
}

export function formatSideChatWorkLines(input: {
  items: readonly BotItemRecord[]
  totalItems: number
  workers: readonly ActiveDispatchSummary[]
  automations?: readonly { id: string; name: string }[]
}): string[] {
  const fmtItem = (i: BotItemRecord) => {
    const t = cleanInlineText(i.title, TITLE_MAX)
    return `#${i.number}${t ? ` "${t}"` : ''} (${itemStatusLabel(i.status)})`
  }
  const more =
    input.totalItems > input.items.length ? ` (+${input.totalItems - input.items.length} more)` : ''
  return [
    ...(input.items.length ? [`Open items: ${input.items.map(fmtItem).join(', ')}${more}.`] : []),
    ...(input.workers.length
      ? [
          `Active workers: ${input.workers.map((w) => (w.title ? `dispatch:${w.id} ("${w.title}")` : `dispatch:${w.id}`)).join(', ')}.`
        ]
      : []),
    ...(input.automations?.length
      ? [
          `Active waits/automations routed here: ${input.automations.map((a) => `"${cleanInlineText(a.name, TITLE_MAX) ?? a.id}"`).join(', ')}.`
        ]
      : [])
  ]
}

/** Returns the side chat's canonical root if `sessionId` is a non-Home, non-background bot chat. */
export function botSideChatRoot(
  bot: Pick<Bot, 'chatSessionId'>,
  sessionId: string,
  lookAround?: BotBackgroundRuns,
  record?: Parameters<typeof isBotBackgroundRun>[1] | null
): OrcaSessionId | null {
  if (!isOrcaSessionId(sessionId)) {
    return null
  }
  const chatRoot = canonicalOrcaSessionId(sessionId)
  const homeRoot =
    bot.chatSessionId && isOrcaSessionId(bot.chatSessionId)
      ? canonicalOrcaSessionId(bot.chatSessionId)
      : null
  return (homeRoot !== null && chatRoot === homeRoot) ||
    (lookAround && isBotBackgroundRun(lookAround, record ?? { sessionId }))
    ? null
    : chatRoot
}

export const hasUnreadSideChatNotice = (
  db: OrchestrationDb,
  toHandle: string,
  field: 'sideChatHandover' | 'sideChatFailure',
  chatRoot: string
): boolean =>
  db.db
    .prepare(
      `SELECT 1 FROM messages WHERE to_handle = ? AND from_handle = ? AND read = 0 AND json_valid(payload) AND json_extract(payload, '$.${field}') = ? LIMIT 1`
    )
    .get(toHandle, BOT_SIDE_CHAT_NOTICE_SENDER, chatRoot) !== undefined

export function postSideChatNotice(
  runtime: Pick<OrcaRuntimeService, 'notifyMessageArrived'>,
  db: OrchestrationDb,
  n: {
    id: string
    target: OrcaSessionId
    type: 'status' | 'escalation'
    subject: string
    body: string
    payload: Record<string, unknown>
  }
): void {
  const to = formatOrcaSessionAddress(n.target)
  db.insertMessage({
    ...n,
    from: BOT_SIDE_CHAT_NOTICE_SENDER,
    to,
    priority: n.type === 'escalation' ? 'high' : 'normal',
    payload: JSON.stringify(n.payload),
    orcaAuthored: 'side-chat-notice'
  })
  runtime.notifyMessageArrived?.(to, n.type)
}

export async function resolveBotHomeNoticeTarget(
  runtime: OrcaRuntimeService,
  bot: Bot
): Promise<OrcaSessionId | null> {
  const { botHomeMailSession } = await import('./bot-mail-chat')
  const home = await botHomeMailSession(runtime, bot)
  return isOrcaSessionId(home) ? canonicalOrcaSessionId(home) : null
}

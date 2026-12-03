// Shared active-work reads and notice helpers for bot side-chat handover and failure alerts.
import { createHash } from 'node:crypto'
import type { Bot } from '../../shared/bot-types'
import { BOT_ITEM_OPEN_STATUSES, type BotItemStatus } from '../../shared/bots/bot-items'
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
export type SideChatActiveWork = {
  runIds: string[]
  workers: ActiveDispatchSummary[]
  hasActiveRuns: boolean
  items: BotItemRecord[]
  totalItems: number
  automationIds: string[]
}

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
  const rows = db.db
    .prepare(
      `SELECT d.id, t.display_name, t.task_title FROM dispatch_contexts d
       LEFT JOIN tasks t ON t.id = d.task_id AND t.run_id = d.run_id
       WHERE d.${column} IN (SELECT value FROM json_each(?)) AND d.status IN ('pending', 'dispatched')
       ORDER BY d.rowid DESC LIMIT ?`
    )
    .all(JSON.stringify(values), NOTICE_LIMIT)
  return rows.flatMap((row): ActiveDispatchSummary[] => {
    const r = typeof row === 'object' && row !== null ? (row as Record<string, unknown>) : null
    if (!r || typeof r.id !== 'string') {
      return []
    }
    const raw =
      (typeof r.display_name === 'string' && r.display_name.trim()) ||
      (typeof r.task_title === 'string' && r.task_title.trim()) ||
      null
    return [{ id: r.id, title: cleanInlineText(raw, TITLE_MAX) }]
  })
}

function hasPendingRunActivity(db: OrchestrationDb, runIds: readonly string[]): boolean {
  if (runIds.length === 0) {
    return false
  }
  const hasUnread =
    db.db
      .prepare(
        `SELECT 1 FROM messages WHERE to_handle IN (SELECT value FROM json_each(?))
         AND read = 0 AND delivery_contract = 'current_delivery' LIMIT 1`
      )
      .get(JSON.stringify(runIds.map((id) => `run:${id}`))) !== undefined
  return (
    hasUnread ||
    db.db
      .prepare(
        `SELECT 1 FROM question_threads
         WHERE run_id IN (SELECT value FROM json_each(?)) AND status = 'pending' LIMIT 1`
      )
      .get(JSON.stringify(runIds)) !== undefined
  )
}

/** Reads Runs, active workers, and open items owned by a side chat in one bounded pass. */
export async function readSideChatActiveWork(
  runtime: Pick<OrcaRuntimeService, 'botItems'>,
  db: OrchestrationDb,
  botId: string,
  fromIds: readonly OrcaSessionId[],
  chatId: string,
  options: { includeItems: boolean; includeCreatedDispatches?: boolean }
): Promise<SideChatActiveWork> {
  const runIdSet = new Set<string>()
  for (const orcaSessionId of fromIds) {
    for (const run of db.runsBoundToCoordinator({
      orcaSessionId,
      paneKey: null,
      terminalHandle: null
    })) {
      runIdSet.add(run.id)
    }
  }
  const runIds = [...runIdSet]
  const workersById = new Map<string, ActiveDispatchSummary>()
  for (const worker of [
    ...queryActiveDispatches(db, 'run_id', runIds),
    ...(options.includeCreatedDispatches
      ? queryActiveDispatches(db, 'creator_orca_session_id', fromIds)
      : [])
  ]) {
    if (!workersById.has(worker.id)) {
      workersById.set(worker.id, worker)
    }
  }
  const workers = [...workersById.values()].slice(0, NOTICE_LIMIT)
  const hasActiveRuns = workers.length > 0 || hasPendingRunActivity(db, runIds)
  if (!options.includeItems) {
    return { runIds, workers, hasActiveRuns, items: [], totalItems: 0, automationIds: [] }
  }
  const itemChatIds = [...new Set([...fromIds, chatId])]
  const store = await runtime.botItems?.existingStore?.().catch(() => null)
  const listed = store
    ? await store
        .list({
          botId,
          statuses: BOT_ITEM_OPEN_STATUSES,
          chatIds: itemChatIds,
          limit: NOTICE_LIMIT
        })
        .catch(() => null)
    : null
  if (!listed || listed.items.length === 0) {
    return { runIds, workers, hasActiveRuns, items: [], totalItems: 0, automationIds: [] }
  }
  const totalItems = Math.max(
    listed.items.length,
    BOT_ITEM_OPEN_STATUSES.reduce((sum, status) => sum + (listed.counts[status] ?? 0), 0)
  )
  const automationIds = new Set<string>()
  const views = await store!.viewRows(listed.items.map((item) => item.uid)).catch(() => null)
  for (const links of Object.values(views?.links ?? {})) {
    for (const link of links) {
      if (link.kind === 'automation') {
        automationIds.add(link.ref)
      }
    }
  }
  return {
    runIds,
    workers,
    hasActiveRuns,
    items: listed.items,
    totalItems,
    automationIds: [...automationIds]
  }
}

export function formatSideChatWorkLines(input: {
  items: readonly BotItemRecord[]
  totalItems: number
  workers: readonly ActiveDispatchSummary[]
  automations?: readonly { id: string; name: string }[]
}): string[] {
  const lines: string[] = []
  if (input.items.length > 0) {
    const more =
      input.totalItems > input.items.length
        ? ` (+${input.totalItems - input.items.length} more)`
        : ''
    const summary = input.items
      .map((i) => {
        const t = cleanInlineText(i.title, TITLE_MAX)
        return `#${i.number}${t ? ` "${t}"` : ''} (${itemStatusLabel(i.status)})`
      })
      .join(', ')
    lines.push(`Open items: ${summary}${more}.`)
  }
  if (input.workers.length > 0) {
    lines.push(
      `Active workers: ${input.workers.map((w) => (w.title ? `dispatch:${w.id} ("${w.title}")` : `dispatch:${w.id}`)).join(', ')}.`
    )
  }
  if (input.automations?.length) {
    lines.push(
      `Active waits/automations routed here: ${input.automations.map((a) => `"${cleanInlineText(a.name, TITLE_MAX) ?? a.id}"`).join(', ')}.`
    )
  }
  return lines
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
  if (
    (homeRoot !== null && chatRoot === homeRoot) ||
    (lookAround && isBotBackgroundRun(lookAround, record ?? { sessionId }))
  ) {
    return null
  }
  return chatRoot
}

export function postSideChatNotice(
  runtime: Pick<OrcaRuntimeService, 'notifyMessageArrived'>,
  db: OrchestrationDb,
  notice: {
    id: string
    target: OrcaSessionId
    type: 'status' | 'escalation'
    subject: string
    body: string
    payload: Record<string, unknown>
  }
): void {
  const to = formatOrcaSessionAddress(notice.target)
  db.insertMessage({
    id: notice.id,
    from: BOT_SIDE_CHAT_NOTICE_SENDER,
    to,
    type: notice.type,
    priority: notice.type === 'escalation' ? 'high' : 'normal',
    subject: notice.subject,
    body: notice.body,
    payload: JSON.stringify(notice.payload),
    orcaAuthored: 'side-chat-notice'
  })
  runtime.notifyMessageArrived?.(to, notice.type)
}

export async function resolveBotHomeNoticeTarget(
  runtime: OrcaRuntimeService,
  bot: Bot,
  explicitTarget?: string
): Promise<OrcaSessionId | null> {
  if (explicitTarget !== undefined) {
    return isOrcaSessionId(explicitTarget) ? canonicalOrcaSessionId(explicitTarget) : null
  }
  const { botHomeMailSession } = await import('./bot-mail-chat')
  const home = await botHomeMailSession(runtime, bot)
  return isOrcaSessionId(home) ? canonicalOrcaSessionId(home) : null
}

// Shared active-work reads and notice helpers for bot side-chat handover and failure alerts.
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
import { runLifecycleWriteTransaction } from '../runtime/orchestration/db/lifecycle-write-transaction-runner'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { isBotBackgroundRun, type BotBackgroundRuns } from './bot-background-run-records'
import type { BotItemRecord } from './bot-items-schema'

const NOTICE_LIMIT = 10
const TITLE_MAX = 80
const itemStatusLabel = (s: BotItemStatus) =>
  s === 'working' ? 'in progress' : s.replace('_', ' ')
const sqlIn = (values: readonly string[]) =>
  values.length <= 200
    ? { clause: `IN (${values.map(() => '?').join(', ')})`, args: values }
    : { clause: 'IN (SELECT value FROM json_each(?))', args: [JSON.stringify(values)] }
const rowStr = (row: unknown, key: string): string | null => {
  const v = row && typeof row === 'object' ? Object.getOwnPropertyDescriptor(row, key)?.value : null
  return typeof v === 'string' ? v : null
}

export type ActiveDispatchSummary = { id: string; runId: string | null; title: string | null }
export const resolveChatRoot = (id: string): string =>
  isOrcaSessionId(id) ? canonicalOrcaSessionId(id) : id
export function cleanInlineText(text: string | null | undefined, max: number): string | null {
  const s = text?.replace(/\s+/g, ' ').trim()
  return !s ? null : s.length > max ? `${s.slice(0, max - 1)}…` : s
}
export function sideChatNames(chatId: string, title: string | null | undefined) {
  const full = cleanInlineText(title, TITLE_MAX)
  const short = cleanInlineText(title, 50)
  return {
    label: full ? `"${full}" (chat:${chatId})` : `chat:${chatId}`,
    subject: short ? `"${short}"` : chatId.slice(0, 8)
  }
}

export function collectCandidateOrcaIds(sessionIds: readonly string[], chatId?: string) {
  const ids = new Set<OrcaSessionId>()
  for (const raw of chatId ? [...sessionIds, chatId] : sessionIds) {
    if (isOrcaSessionId(raw)) {
      ids.add(canonicalOrcaSessionId(raw)).add(raw)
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
  const { clause, args } = sqlIn(values)
  const titleExpr = `COALESCE(NULLIF(TRIM(t.display_name), ''), NULLIF(TRIM(t.task_title), ''))`
  const rows = db.db
    .prepare(
      `SELECT d.id AS id, d.run_id AS run_id, ${titleExpr} AS title FROM dispatch_contexts d LEFT JOIN tasks t ON t.id = d.task_id AND t.run_id = d.run_id WHERE d.${column} ${clause} AND d.status IN ('pending', 'dispatched')
       UNION ALL
       SELECT rd.dispatch_id AS id, rd.run_id AS run_id, ${titleExpr} AS title FROM remote_dispatches rd LEFT JOIN tasks t ON t.id = rd.task_id AND t.run_id = rd.run_id WHERE rd.${column} ${clause} AND rd.status IN ('pending', 'dispatched') AND rd.task_settled_here = 0 LIMIT ?`
    )
    .all(...args, ...args, NOTICE_LIMIT)
  return rows.flatMap((r): ActiveDispatchSummary[] => {
    const id = rowStr(r, 'id')
    return id
      ? [{ id, runId: rowStr(r, 'run_id'), title: cleanInlineText(rowStr(r, 'title'), TITLE_MAX) }]
      : []
  })
}

/** Unbinds finished Runs so only active Runs transfer to Home Chat on close/replacement. */
export function unbindFinishedRuns(db: OrchestrationDb, runIds: readonly string[]): void {
  if (runIds.length === 0) {
    return
  }
  const stmt = db.db.prepare(
    `UPDATE runs SET coordinator_handle = NULL, coordinator_pane_key = NULL, coordinator_orca_session_id = NULL, coordinator_orca_session_id_generation = NULL, consumer_generation = consumer_generation + 1, updated_at = datetime('now') WHERE id = ?`
  )
  runLifecycleWriteTransaction(db.db, 'unbind_finished_runs', () => {
    for (const id of runIds) {
      stmt.run(id)
      db.fenceUnacknowledgedMailboxDeliveries(`run:${id}`)
    }
  })
}

/** Synchronously reads Runs and active local/remote workers bound to a side chat. */
export function readSideChatRuns(
  db: OrchestrationDb,
  fromIds: readonly OrcaSessionId[],
  includeCreated = false
) {
  const boundRunIds = [
    ...new Set(
      fromIds.flatMap((orcaSessionId) =>
        db
          .runsBoundToCoordinator({ orcaSessionId, paneKey: null, terminalHandle: null })
          .map((r) => r.id)
      )
    )
  ]
  const runWorkers = queryActiveDispatches(db, 'run_id', boundRunIds)
  const allWorkers = [
    ...runWorkers,
    ...(includeCreated ? queryActiveDispatches(db, 'creator_orca_session_id', fromIds) : [])
  ]
  const workers = [...new Map(allWorkers.map((w) => [w.id, w])).values()].slice(0, NOTICE_LIMIT)
  const activeRunSet = new Set(runWorkers.flatMap((w) => (w.runId ? [w.runId] : [])))
  if (boundRunIds.length > 0) {
    const mailIn = sqlIn(boundRunIds.map((id) => `run:${id}`))
    const runIn = sqlIn(boundRunIds)
    for (const r of db.db
      .prepare(
        `SELECT DISTINCT substr(to_handle, 5) AS run_id FROM messages WHERE to_handle ${mailIn.clause} AND read = 0 AND delivery_contract = 'current_delivery'
         UNION SELECT DISTINCT run_id FROM question_threads WHERE run_id ${runIn.clause} AND status = 'pending'`
      )
      .all(...mailIn.args, ...runIn.args)) {
      const id = rowStr(r, 'run_id')
      if (id) {
        activeRunSet.add(id)
      }
    }
  }
  const runIds = [...activeRunSet]
  const qIn =
    includeCreated && fromIds.length > 0 && !runIds.length && !workers.length
      ? sqlIn(fromIds.map((id) => `session:${id}`))
      : null
  const hasActiveRuns =
    runIds.length > 0 ||
    workers.length > 0 ||
    (qIn !== null &&
      db.db
        .prepare(
          `SELECT 1 FROM bot_requests WHERE taken_by ${qIn.clause} AND awaiting = 1 UNION ALL SELECT 1 FROM remote_owned_questions WHERE taken_by ${qIn.clause} AND awaiting = 1 LIMIT 1`
        )
        .get(...qIn.args, ...qIn.args) !== undefined)
  return {
    runIds,
    finishedRunIds: boundRunIds.filter((id) => !activeRunSet.has(id)),
    workers,
    hasActiveRuns
  }
}

/** Reads Runs, active workers, and open items owned by a side chat without scanning closed history. */
export async function readSideChatActiveWork(
  runtime: Pick<OrcaRuntimeService, 'botItems'>,
  db: OrchestrationDb,
  botId: string,
  fromIds: readonly OrcaSessionId[],
  chatId: string,
  opts: { includeItems: boolean; includeCreatedDispatches?: boolean }
) {
  const runs = readSideChatRuns(db, fromIds, opts.includeCreatedDispatches)
  const store = opts.includeItems
    ? await runtime.botItems?.existingStore?.().catch(() => null)
    : null
  const listed = await store
    ?.openInChats(botId, [...new Set([...fromIds, chatId])], NOTICE_LIMIT)
    .catch(() => null)
  return { ...runs, items: listed?.items ?? [], totalItems: listed?.total ?? 0 }
}

const fmtItem = (x: BotItemRecord) => {
  const t = cleanInlineText(x.title, TITLE_MAX)
  return `#${x.number}${t ? ` "${t}"` : ''} (${itemStatusLabel(x.status)})`
}

export function formatSideChatWorkLines(
  i: {
    items: readonly BotItemRecord[]
    totalItems: number
    workers: readonly ActiveDispatchSummary[]
    automations?: readonly { id: string; name: string }[]
    hasActiveRuns?: boolean
  },
  runFallback?: string
): string[] {
  const extra = i.totalItems > i.items.length ? ` (+${i.totalItems - i.items.length} more)` : ''
  return [
    i.items.length ? `Open items: ${i.items.map(fmtItem).join(', ')}${extra}.` : '',
    i.workers.length
      ? `Active workers: ${i.workers.map((w) => (w.title ? `dispatch:${w.id} ("${w.title}")` : `dispatch:${w.id}`)).join(', ')}.`
      : i.hasActiveRuns && runFallback
        ? runFallback
        : '',
    i.automations?.length
      ? `Active waits/automations routed here: ${i.automations.map((a) => `"${cleanInlineText(a.name, TITLE_MAX) ?? a.id}"`).join(', ')}.`
      : ''
  ].filter(Boolean)
}

/** Returns the side chat's canonical root if `sessionId` is a non-Home, non-background bot chat. */
export function botSideChatRoot(
  bot: Pick<Bot, 'chatSessionId'>,
  sessionId: string,
  lookAround?: BotBackgroundRuns,
  record?: Parameters<typeof isBotBackgroundRun>[1] | null
): OrcaSessionId | null {
  const chatRoot = isOrcaSessionId(sessionId) ? canonicalOrcaSessionId(sessionId) : null
  return !chatRoot ||
    (bot.chatSessionId && resolveChatRoot(bot.chatSessionId) === chatRoot) ||
    (lookAround && isBotBackgroundRun(lookAround, record ?? { sessionId }))
    ? null
    : chatRoot
}

export const hasUnreadSideChatNotice = (
  db: OrchestrationDb,
  target: OrcaSessionId,
  field: 'sideChatHandover' | 'sideChatFailure',
  chatRoot: string
): boolean =>
  db.db
    .prepare(
      `SELECT 1 FROM messages WHERE to_handle = ? AND from_handle = ? AND read = 0 AND json_valid(payload) AND json_extract(payload, '$.${field}') = ? LIMIT 1`
    )
    .get(formatOrcaSessionAddress(target), BOT_SIDE_CHAT_NOTICE_SENDER, chatRoot) !== undefined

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

export async function resolveBotHomeNoticeTarget(runtime: OrcaRuntimeService, bot: Bot) {
  const { botHomeMailSession } = await import('./bot-mail-chat')
  const home = await botHomeMailSession(runtime, bot)
  return isOrcaSessionId(home) ? canonicalOrcaSessionId(home) : null
}

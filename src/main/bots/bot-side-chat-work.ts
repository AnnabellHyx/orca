// Shared active-work reads and notice helpers for bot side-chat handover and failure alerts.
import type { Bot } from '../../shared/bot-types'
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
const sqlIn = (values: readonly string[]) =>
  values.length <= 200
    ? { clause: `IN (${values.map(() => '?').join(', ')})`, args: values }
    : { clause: 'IN (SELECT value FROM json_each(?))', args: [JSON.stringify(values)] }
const rowStr = (row: unknown, key: string): string | null => {
  const v = row && typeof row === 'object' ? Object.getOwnPropertyDescriptor(row, key)?.value : null
  return typeof v === 'string' ? v : null
}
const rowIds = (rows: unknown[], key: string) =>
  rows.map((r) => rowStr(r, key)).filter((v): v is string => v !== null)
export type ActiveDispatchSummary = { id: string; runId: string | null; title: string | null }
export const toOrcaId = (id: string | null | undefined): OrcaSessionId | null =>
  id && isOrcaSessionId(id) ? canonicalOrcaSessionId(id) : null
export const resolveChatRoot = (id: string) => toOrcaId(id) ?? id
export const cleanInlineText = (text: string | null | undefined, max: number) => {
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
export const collectCandidateOrcaIds = (sessionIds: readonly string[], chatId?: string) => [
  ...new Set(
    (chatId ? [...sessionIds, chatId] : sessionIds).flatMap((raw) =>
      isOrcaSessionId(raw) ? [canonicalOrcaSessionId(raw), raw] : []
    )
  )
]

function queryActiveDispatches(
  db: OrchestrationDb,
  col: 'run_id' | 'creator_orca_session_id',
  values: readonly string[]
): ActiveDispatchSummary[] {
  if (!values.length) {
    return []
  }
  const { clause, args } = sqlIn(values)
  const local =
    col === 'creator_orca_session_id'
      ? `d.creator_orca_session_id ${clause} AND d.creator_orca_session_id IS NOT NULL AND +d.status IN ('pending', 'dispatched')`
      : `d.run_id ${clause} AND d.status IN ('pending', 'dispatched')`
  const title = `COALESCE(NULLIF(TRIM(t.display_name), ''), NULLIF(TRIM(t.task_title), ''))`
  const sql = `SELECT d.id AS id, d.run_id AS run_id, ${title} AS title FROM dispatch_contexts d LEFT JOIN tasks t ON t.id = d.task_id AND t.run_id = d.run_id WHERE ${local} UNION ALL SELECT rd.dispatch_id AS id, rd.run_id AS run_id, ${title} AS title FROM remote_dispatches rd LEFT JOIN tasks t ON t.id = rd.task_id AND t.run_id = rd.run_id WHERE rd.${col} ${clause} AND rd.status IN ('pending', 'dispatched') AND rd.task_settled_here = 0 LIMIT ?`
  return db.db
    .prepare(sql)
    .all(...args, ...args, NOTICE_LIMIT)
    .flatMap((r) => {
      const id = rowStr(r, 'id')
      return id
        ? [
            {
              id,
              runId: rowStr(r, 'run_id'),
              title: cleanInlineText(rowStr(r, 'title'), TITLE_MAX)
            }
          ]
        : []
    })
}

/** Unbinds finished Runs still owned by `fromIds` so closed chats do not keep or clobber custody. */
export function unbindFinishedRuns(
  db: OrchestrationDb,
  runIds: readonly string[],
  fromIds: readonly OrcaSessionId[]
): void {
  if (!runIds.length || !fromIds.length) {
    return
  }
  const runIn = sqlIn(runIds)
  const fromIn = sqlIn(fromIds)
  let changed: string[] = []
  db.db.exec('BEGIN IMMEDIATE')
  try {
    const sql = `UPDATE runs SET coordinator_handle = NULL, coordinator_pane_key = NULL, coordinator_orca_session_id = NULL, coordinator_orca_session_id_generation = NULL, consumer_generation = consumer_generation + 1, updated_at = datetime('now') WHERE id ${runIn.clause} AND coordinator_orca_session_id ${fromIn.clause} RETURNING id`
    changed = rowIds(db.db.prepare(sql).all(...runIn.args, ...fromIn.args), 'id').map((id) => {
      db.fenceUnacknowledgedMailboxDeliveries(`run:${id}`)
      return `run:${id}`
    })
    db.db.exec('COMMIT')
  } catch (error) {
    db.db.exec('ROLLBACK')
    throw error
  }
  if (changed.length) {
    db.crewChanges.notify(
      Object.assign(new Set(['topology'] as const), { trafficAddresses: new Set(changed) })
    )
  }
}

export function readSideChatRuns(
  db: OrchestrationDb,
  fromIds: readonly OrcaSessionId[],
  includeCreated = false
) {
  const bound = [
    ...new Set(
      fromIds.flatMap((id) =>
        db
          .runsBoundToCoordinator({ orcaSessionId: id, paneKey: null, terminalHandle: null })
          .map((r) => r.id)
      )
    )
  ]
  let runIds: string[] = []
  if (bound.length) {
    const r = sqlIn(bound)
    const m = sqlIn(bound.map((id) => `run:${id}`))
    const sql = `SELECT DISTINCT run_id FROM dispatch_contexts WHERE run_id ${r.clause} AND status IN ('pending', 'dispatched') UNION SELECT DISTINCT run_id FROM remote_dispatches WHERE run_id ${r.clause} AND status IN ('pending', 'dispatched') AND task_settled_here = 0 UNION SELECT DISTINCT l.run_id FROM remote_run_links l JOIN remote_placements rp ON rp.conversation_id = l.conversation_id WHERE l.run_id ${r.clause} AND l.state = 'open' AND rp.state = 'reserved' UNION SELECT DISTINCT substr(to_handle, 5) AS run_id FROM messages WHERE to_handle ${m.clause} AND read = 0 AND delivery_contract = 'current_delivery' UNION SELECT DISTINCT run_id FROM question_threads WHERE run_id ${r.clause} AND status = 'pending'`
    runIds = rowIds(
      db.db.prepare(sql).all(...r.args, ...r.args, ...r.args, ...m.args, ...r.args),
      'run_id'
    )
  }
  const activeRunSet = new Set(runIds)
  const all = [
    ...queryActiveDispatches(db, 'run_id', runIds),
    ...(includeCreated ? queryActiveDispatches(db, 'creator_orca_session_id', fromIds) : [])
  ]
  const workers = [...new Map(all.map((w) => [w.id, w])).values()].slice(0, NOTICE_LIMIT)
  let hasActiveRuns = Boolean(runIds.length || workers.length)
  if (!hasActiveRuns && includeCreated && fromIds.length) {
    const q = sqlIn(fromIds.map((id) => `session:${id}`))
    const f = sqlIn(fromIds)
    const qSql = `SELECT 1 FROM bot_requests WHERE taken_by ${q.clause} AND awaiting = 1 UNION ALL SELECT 1 FROM remote_owned_questions WHERE taken_by ${q.clause} AND awaiting = 1 UNION ALL SELECT 1 FROM remote_run_links l CROSS JOIN remote_placements rp ON rp.conversation_id = l.conversation_id WHERE l.state = 'open' AND rp.creator_orca_session_id ${f.clause} AND rp.state = 'reserved' LIMIT 1`
    hasActiveRuns = db.db.prepare(qSql).get(...q.args, ...q.args, ...f.args) !== undefined
  }
  const finishedRunIds = bound.filter((id) => !activeRunSet.has(id))
  return { runIds, finishedRunIds, workers, hasActiveRuns }
}

export async function readSideChatActiveWork(
  runtime: Pick<OrcaRuntimeService, 'botItems' | 'getOrchestrationDb'>,
  botId: string,
  fromIds: readonly OrcaSessionId[],
  chatId: string,
  includeItems = true,
  includeCreated = false
) {
  const runs = readSideChatRuns(runtime.getOrchestrationDb(), fromIds, includeCreated)
  const store = includeItems ? await runtime.botItems?.existingStore?.().catch(() => null) : null
  const listed = await store
    ?.openInChats(botId, [...new Set([...fromIds, chatId])], NOTICE_LIMIT)
    .catch(() => null)
  return { ...runs, items: listed?.items ?? [], totalItems: listed?.total ?? 0 }
}

const fmtItem = (x: BotItemRecord) => {
  const t = cleanInlineText(x.title, TITLE_MAX)
  const st = x.status === 'working' ? 'in progress' : x.status.replace('_', ' ')
  return `#${x.number}${t ? ` "${t}"` : ''} (${st})`
}
export function formatSideChatWorkLines(
  i: Pick<
    Awaited<ReturnType<typeof readSideChatActiveWork>>,
    'items' | 'totalItems' | 'workers' | 'hasActiveRuns'
  > & {
    automations?: readonly { id: string; name: string }[]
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

export function botSideChatRoot(
  bot: Pick<Bot, 'chatSessionId'>,
  sessionId: string,
  lookAround?: BotBackgroundRuns,
  record?: Parameters<typeof isBotBackgroundRun>[1] | null
): OrcaSessionId | null {
  const root = toOrcaId(sessionId)
  return !root ||
    (bot.chatSessionId && resolveChatRoot(bot.chatSessionId) === root) ||
    (lookAround && isBotBackgroundRun(lookAround, record ?? { sessionId }))
    ? null
    : root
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
  runtime: Pick<OrcaRuntimeService, 'getOrchestrationDb' | 'notifyMessageArrived'>,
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
  runtime.getOrchestrationDb().insertMessage({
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
  return toOrcaId(await botHomeMailSession(runtime, bot))
}

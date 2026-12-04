// Shared active-work reads and notice helpers for bot side-chat handover and failure alerts.
import type { Bot } from '../../shared/bot-types'
import { BOT_SIDE_CHAT_NOTICE_SENDER } from '../../shared/bots/bot-side-chat-notice-sender'
import {
  formatOrcaSessionAddress,
  isOrcaSessionId,
  type OrcaSessionId
} from '../../shared/agent-session/identity/orca-session-address'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionRequestFailure } from '../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { canonicalOrcaSessionId } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import type { ChatRequestError } from '../runtime/orchestration/workers/turn-stops/chat-worker-error-words'
import { isBotBackgroundRun, type BotBackgroundRuns } from './bot-background-run-records'
import type { BotItemRecord } from './bot-items-schema'

const NOTICE_LIMIT = 10
const TITLE_MAX = 80
const sqlIn = (v: readonly string[]) =>
  v.length <= 200
    ? { clause: `IN (${v.map(() => '?').join(', ')})`, args: v }
    : { clause: 'IN (SELECT value FROM json_each(?))', args: [JSON.stringify(v)] }
const rowStr = (row: unknown, key: string) => {
  const v = row && typeof row === 'object' ? Object.getOwnPropertyDescriptor(row, key)?.value : null
  return typeof v === 'string' ? v : null
}
const rowIds = (rows: unknown[], key: string) =>
  rows.map((r) => rowStr(r, key)).filter((v): v is string => v !== null)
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
export const collectCandidateOrcaIds = (ids: readonly string[], chatId?: string) => [
  ...new Set(
    (chatId ? [...ids, chatId] : ids).flatMap((r) =>
      isOrcaSessionId(r) ? [canonicalOrcaSessionId(r), r] : []
    )
  )
]
function queryActiveDispatches(
  db: OrchestrationDb,
  col: 'run_id' | 'creator_orca_session_id',
  values: readonly string[]
) {
  if (!values.length) {
    return []
  }
  const { clause, args } = sqlIn(values)
  const nn = (a: string) =>
    col === 'creator_orca_session_id' ? ` AND ${a}.creator_orca_session_id IS NOT NULL` : ''
  const title = `COALESCE(NULLIF(TRIM(t.display_name), ''), NULLIF(TRIM(t.task_title), ''))`
  const sql = `SELECT d.id AS id, d.run_id AS run_id, ${title} AS title FROM dispatch_contexts d LEFT JOIN tasks t ON t.id = d.task_id AND t.run_id = d.run_id WHERE d.${col} ${clause}${nn('d')} AND d.status IN ('pending', 'dispatched') UNION ALL SELECT rd.dispatch_id AS id, rd.run_id AS run_id, ${title} AS title FROM remote_dispatches rd LEFT JOIN tasks t ON t.id = rd.task_id AND t.run_id = rd.run_id WHERE rd.${col} ${clause}${nn('rd')} AND rd.status IN ('pending', 'dispatched') AND rd.task_settled_here = 0 LIMIT ?`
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

/** Unbinds finished Runs still owned by `from` so closed chats do not keep or clobber custody. */
export function unbindFinishedRuns(
  db: OrchestrationDb,
  ids: readonly string[],
  from: readonly OrcaSessionId[]
) {
  if (!ids.length || !from.length) {
    return
  }
  const r = sqlIn(ids)
  const f = sqlIn(from)
  let changed: string[] = []
  db.db.exec('BEGIN IMMEDIATE')
  try {
    const sql = `UPDATE runs SET coordinator_handle = NULL, coordinator_pane_key = NULL, coordinator_orca_session_id = NULL, coordinator_orca_session_id_generation = NULL, consumer_generation = consumer_generation + 1, updated_at = datetime('now') WHERE id ${r.clause} AND coordinator_orca_session_id ${f.clause} RETURNING id`
    changed = rowIds(db.db.prepare(sql).all(...r.args, ...f.args), 'id').map((id) => {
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
export function readSideChatRuns(db: OrchestrationDb, from: readonly OrcaSessionId[], inc = false) {
  const bound = [
    ...new Set(
      from.flatMap((orcaSessionId) =>
        db
          .runsBoundToCoordinator({ orcaSessionId, paneKey: null, terminalHandle: null })
          .map((r) => r.id)
      )
    )
  ]
  let runIds: string[] = []
  if (bound.length) {
    const r = sqlIn(bound)
    const m = sqlIn(bound.map((id) => `run:${id}`))
    const sql = `SELECT DISTINCT run_id FROM dispatch_contexts WHERE run_id ${r.clause} AND status IN ('pending', 'dispatched') UNION SELECT DISTINCT run_id FROM remote_dispatches WHERE run_id ${r.clause} AND status IN ('pending', 'dispatched') AND task_settled_here = 0 UNION SELECT DISTINCT l.run_id FROM remote_run_links l JOIN remote_placements rp ON rp.conversation_id = l.conversation_id WHERE l.run_id ${r.clause} AND l.state = 'open' AND rp.state = 'reserved' UNION SELECT DISTINCT run_id FROM tasks WHERE run_id ${r.clause} AND status IN ('pending', 'ready', 'dispatched', 'blocked') UNION SELECT DISTINCT run_id FROM decision_gates WHERE run_id ${r.clause} AND status = 'pending' UNION SELECT DISTINCT substr(to_handle, 5) AS run_id FROM messages WHERE to_handle ${m.clause} AND read = 0 AND delivery_contract = 'current_delivery' UNION SELECT DISTINCT run_id FROM question_threads WHERE run_id ${r.clause} AND status = 'pending' UNION SELECT DISTINCT run_id FROM remote_owned_questions WHERE run_id ${r.clause} AND ended IS NULL UNION SELECT DISTINCT substr(m.from_handle, 5) AS run_id FROM messages m JOIN bot_requests br ON br.message_id = m.id WHERE m.from_handle ${m.clause} AND m.type IN ('question', 'handoff') AND substr(m.from_handle, 1, 4) = 'run:' AND NOT EXISTS (SELECT 1 FROM bot_request_outcomes o WHERE o.message_id = br.message_id) UNION SELECT DISTINCT substr(asker, 5) AS run_id FROM peer_questions_out WHERE asker ${m.clause} AND awaiting = 1`
    const args = [r, r, r, r, r, m, r, r, m, m].flatMap((x) => x.args)
    runIds = rowIds(db.db.prepare(sql).all(...args), 'run_id')
  }
  const activeRunSet = new Set(runIds)
  const all = [
    ...queryActiveDispatches(db, 'run_id', runIds),
    ...(inc ? queryActiveDispatches(db, 'creator_orca_session_id', from) : [])
  ]
  const workers = [...new Map(all.map((w) => [w.id, w])).values()].slice(0, NOTICE_LIMIT)
  let hasActiveRuns = Boolean(runIds.length || workers.length)
  if (!hasActiveRuns && inc && from.length) {
    const q = sqlIn(from.map((id) => `session:${id}`))
    const f = sqlIn(from)
    const qSql = `SELECT 1 FROM bot_requests WHERE taken_by ${q.clause} AND awaiting = 1 UNION ALL SELECT 1 FROM question_threads WHERE taken_by ${q.clause} AND awaiting = 1 UNION ALL SELECT 1 FROM remote_owned_questions WHERE taken_by ${q.clause} AND awaiting = 1 UNION ALL SELECT 1 FROM remote_placements rp CROSS JOIN remote_run_links l ON l.conversation_id = rp.conversation_id WHERE rp.creator_orca_session_id ${f.clause} AND rp.state = 'reserved' AND rp.creator_orca_session_id IS NOT NULL AND l.state = 'open' LIMIT 1`
    hasActiveRuns =
      db.db.prepare(qSql).get(...q.args, ...q.args, ...q.args, ...f.args) !== undefined
  }
  const finishedRunIds = bound.filter((id) => !activeRunSet.has(id))
  return { runIds, finishedRunIds, workers, hasActiveRuns }
}
export async function readSideChatItems(
  rt: Pick<OrcaRuntimeService, 'botItems'>,
  botId: string,
  from: readonly OrcaSessionId[],
  chatId: string,
  inc = true
) {
  const store = inc ? await rt.botItems?.existingStore?.().catch(() => null) : null
  const listed = await store
    ?.openInChats(botId, [...new Set([...from, chatId])], NOTICE_LIMIT)
    .catch(() => null)
  return { items: listed?.items ?? [], totalItems: listed?.total ?? 0 }
}
const fmtItem = (x: BotItemRecord) =>
  `#${x.number}${cleanInlineText(x.title, TITLE_MAX) ? ` "${cleanInlineText(x.title, TITLE_MAX)}"` : ''} (${x.status === 'working' ? 'in progress' : x.status.replace('_', ' ')})`
export function formatSideChatWorkLines(
  i: Pick<ReturnType<typeof readSideChatRuns>, 'workers' | 'hasActiveRuns'> &
    Awaited<ReturnType<typeof readSideChatItems>> & {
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
  to: OrcaSessionId,
  field: 'sideChatHandover' | 'sideChatFailure',
  root: string
) =>
  db.db
    .prepare(
      `SELECT 1 FROM messages WHERE to_handle = ? AND from_handle = ? AND read = 0 AND json_valid(payload) AND json_extract(payload, '$.${field}') = ? LIMIT 1`
    )
    .get(formatOrcaSessionAddress(to), BOT_SIDE_CHAT_NOTICE_SENDER, root) !== undefined
export function postSideChatNotice(
  rt: Pick<OrcaRuntimeService, 'getOrchestrationDb' | 'notifyMessageArrived'>,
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
  rt.getOrchestrationDb().insertMessage({
    ...n,
    from: BOT_SIDE_CHAT_NOTICE_SENDER,
    to,
    priority: n.type === 'escalation' ? 'high' : 'normal',
    payload: JSON.stringify(n.payload),
    orcaAuthored: 'side-chat-notice'
  })
  rt.notifyMessageArrived?.(to, n.type)
}
export const resolveBotHomeNoticeTarget = async (rt: OrcaRuntimeService, bot: Bot) =>
  toOrcaId(await (await import('./bot-mail-chat')).botHomeMailSession(rt, bot))
export async function isFailureUnrecovered(
  { sessionId, kind, id }: StructuredAgentSessionRequestFailure,
  err: ChatRequestError
): Promise<boolean> {
  const host = getStructuredAgentSessionHost()
  const isTurn = kind === 'turn'
  const rec = (s: ReturnType<NonNullable<typeof host>['readStatusSummary']>) =>
    s?.status === 'working' ||
    s?.status === 'attention' ||
    Boolean(isTurn && s?.turnOutcome === 'success')
  if (rec(host?.readStatusSummary?.(sessionId))) {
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
  const a = host?.readStatusSummary?.(sessionId)
  return (
    !rec(a) &&
    disp === 'ended' &&
    (state?.turnItemId === id || (!state && a?.status === 'idle' && a.turnOutcome === 'failure'))
  )
}

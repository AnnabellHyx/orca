import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Automation } from '../../shared/automations/automation-definition'
import type { Bot } from '../../shared/bot-types'
import { BOT_SIDE_CHAT_NOTICE_SENDER } from '../../shared/bots/bot-side-chat-notice-sender'
import type { AgentSessionExecutionLocation } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentJournalSnapshot } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { StructuredAgentSessionRequestFailure } from '../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import {
  formatOrcaSessionAddress,
  isOrcaSessionId,
  type OrcaSessionId
} from '../../shared/agent-session/identity/orca-session-address'
import { testOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address-test-fixture'
import { agentSessionConversationView } from '../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import {
  createQueuedMessageTestRig,
  QUEUED_RIG_CALLER,
  type QueuedMessageTestRig
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import {
  hostTestAttachParams,
  hostTestOperationId
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { eventually } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { deleteOrcaChat } from '../native-chat/chat-deletion/orca-chat-delete'
import { agentSessionRecordFixture } from '../native-chat/testing/agent-session-record-test-fixture'
import { closeStructuredAgentSessionChild } from '../runtime/agent-session/lifecycle/structured-agent-session-close'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { currentRunCoordinatorOrcaSessionId } from '../runtime/orchestration/db/runs/run-coordinator-orca-session'
import { dispatchReportMailbox } from '../runtime/orchestration/workers/reports/dispatch-report-mailbox'
import { settleBotRequestFailure } from '../runtime/rpc/methods/orchestration/messaging/bot-request-outcome'
import { botChatSessions } from './bot-chat-session'
import { closeReplacedBotChat, handOverReplacedBotChatRuns } from './bot-chat-replacement'
import { handOverBotChatToHome, withoutBotHandover } from './bot-side-chat-handover'
import { BotItemsStore } from './bot-items-store'
import type { BotItemsRemote } from './bot-items-ops'

const HOME = testOrcaSessionId('7b0c4c55-1f7e-4c55-9d43-1b1a8c3c1200')
const SIDE = testOrcaSessionId('7b0c4c55-1f7e-4c55-9d43-1b1a8c3c1201')
const IDLE_SIDE = testOrcaSessionId('7b0c4c55-1f7e-4c55-9d43-1b1a8c3c1202')
const OTHER_CHAT = testOrcaSessionId('7b0c4c55-1f7e-4c55-9d43-1b1a8c3c1203')
const HOME_FOLDER_ID = 'fw-bot-1200'

const makeBot = (chatSessionId: string = HOME, agent: 'codex' | 'claude' = 'codex'): Bot => ({
  id: 'bot-1200',
  name: 'Builder Bot',
  hostId: 'local',
  folder: 'builder-bot',
  folderWorkspaceId: HOME_FOLDER_ID,
  agent,
  avatar: null,
  paused: false,
  permissionMode: 'ask',
  notifications: { needsPermission: true, taskComplete: true, couldNotFinish: true },
  members: [],
  slack: null,
  chatSessionId,
  linear: null,
  github: null,
  createdAt: 1,
  updatedAt: 1
})
// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow test stub providing only the runtime collaborators exercised by these invariants.
const asRuntime = (stub: unknown) => stub as OrcaRuntimeService
const botRecord = (sessionId: string, conversationName?: string) =>
  agentSessionConversationView(
    agentSessionRecordFixture({
      sessionId,
      location: { workspaceId: folderWorkspaceKey(HOME_FOLDER_ID) },
      ...(conversationName ? { conversationName } : {})
    })
  )
function asyncItemsRemote(store: BotItemsStore): BotItemsRemote {
  const remote = {
    openInChats: async (b: string, c: readonly string[], l: number) => store.openInChats(b, c, l)
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow test stub exposing only the BotItemsRemote method read by side-chat handover and failure alerts.
  return remote as unknown as BotItemsRemote
}

function makeFakeHost(
  records: Map<string, ReturnType<typeof agentSessionConversationView>>,
  options: {
    usageLimitState?: {
      state: 'scheduled' | 'off' | 'cancelled' | 'failed'
      turnItemId?: string
      resetsAt?: number
    }
    usageLimitDisposition?: 'pending' | 'ended' | 'ambiguous'
    statusSummary?: { status: 'idle' | 'working' | 'attention' | null; turnOutcome?: string }
    clearedFrom?: Map<string, string>
  } = {}
) {
  const retired = new Set<string>()
  const revision = {}
  const store = {
    getRecord: (id: string) => records.get(id) ?? null,
    getConversation: (id: string) => records.get(id) ?? null,
    listRecords: () => [...records.values()],
    listConversations: () => [...records.values()],
    lineageRevision: () => revision,
    ...(options.clearedFrom
      ? { latestClearedFrom: (id: string) => options.clearedFrom!.get(id) ?? null }
      : {}),
    isSessionTabRetired: (id: string) => retired.has(id),
    isSessionTabVisible: (id: string) => records.has(id) && !retired.has(id),
    readOnly: false
  }
  const emptyReads = {
    turnAttribution: async () => ({ messages: [] }),
    queue: async () => ({ kind: 'get', card: null }),
    operationWindow: async () => ({ snapshot: { items: [], submissions: [] } })
  }
  const host = {
    deps: { store, logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } },
    reads: {
      agentStarting: () => false,
      startWindingDown: () => false,
      startAttemptsEnded: async () => {}
    },
    hasSession: () => false,
    isSessionTabVisible: (id: string) => records.has(id) && !retired.has(id),
    getSessionTabId: (id: string) => (records.has(id) && !retired.has(id) ? `tab-${id}` : null),
    setSessionTabVisibility: vi.fn(async (id: string, visible: boolean) => {
      void (visible ? retired.delete(id) : retired.add(id))
    }),
    close: vi.fn(async () => {}),
    readUsageLimitContinue: vi.fn(async () => options.usageLimitState),
    readStatusSummary: vi.fn(() => options.statusSummary),
    usageLimitContinue: {
      disposition: vi.fn(async () => options.usageLimitDisposition ?? 'ended')
    },
    journalReads: vi.fn(async () => emptyReads),
    conversation: vi.fn(async () => ({
      journal: { reads: emptyReads, readInOrder: <T>(fn: (reads: unknown) => T) => fn(emptyReads) }
    }))
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow test host implementing only the collaborators exercised by these invariants.
  return { host: host as unknown as StructuredAgentSessionHost, retired }
}

function messagesFor(db: OrchestrationDb, sessionId: OrcaSessionId) {
  type MsgRow = Record<
    'id' | 'from_handle' | 'to_handle' | 'type' | 'priority' | 'subject' | 'body',
    string
  > & {
    payload: string | null
    read: number
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: matches SQLite messages table columns queried in this test helper.
  return db.db
    .prepare('SELECT * FROM messages WHERE to_handle = ? ORDER BY sequence ASC')
    .all(formatOrcaSessionAddress(sessionId)) as MsgRow[]
}

const attachRig = (
  host: StructuredAgentSessionHost,
  sessionId: OrcaSessionId,
  threadId: string,
  location: AgentSessionExecutionLocation
) =>
  host.attach(
    QUEUED_RIG_CALLER,
    hostTestAttachParams(null, {
      envelope: {
        sessionId,
        clientOperationId: hostTestOperationId(),
        expectedRuntimeFence: null,
        payloadFingerprint: ''
      },
      providerHandle: { kind: 'codex', threadId },
      location
    })
  )

const createCoordRun = (
  db: OrchestrationDb,
  objective: string,
  coordinatorOrcaSessionId: OrcaSessionId
) =>
  db.createRun({
    objective,
    coordinatorHandle: null,
    coordinatorPaneKey: null,
    coordinatorOrcaSessionId
  })
const addDispatch = (db: OrchestrationDb, taskId: string, assigneeHandle: string) =>
  db.createDispatchContext({
    taskId,
    assigneeHandle,
    creator: { kind: 'system' },
    maxDepth: Number.MAX_SAFE_INTEGER
  })

describe('bot side-chat close, delete, replace, and failure handover to Home Chat', () => {
  let rig: QueuedMessageTestRig | undefined
  let db: OrchestrationDb | undefined
  let itemsStore: BotItemsStore | undefined
  let tmpDir: string | undefined

  afterEach(async () => {
    setStructuredAgentSessionHost(null)
    await rig?.dispose()
    rig = undefined
    db?.close()
    db = undefined
    itemsStore?.dispose()
    itemsStore = undefined
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true })
      tmpDir = undefined
    }
  })

  it('hands over active Runs, repoints unread worker mail, retargets item-linked automations, and notifies Home Chat once on side-chat delete', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'orca-side-chat-delete-'))
    db = new OrchestrationDb(join(tmpDir, 'orchestration.db'))
    itemsStore = BotItemsStore.open(join(tmpDir, 'bot-items.sqlite'))
    const botLocation: AgentSessionExecutionLocation = {
      executionHostId: LOCAL_EXECUTION_HOST_ID,
      wslDistro: null,
      workspaceId: folderWorkspaceKey(HOME_FOLDER_ID),
      workspaceKind: 'folder'
    }
    rig = await createQueuedMessageTestRig({
      sessionId: SIDE,
      location: botLocation
    })
    const { host } = rig
    setStructuredAgentSessionHost(host)
    await eventually(() =>
      expect(host.collaboratorsForTests().sessions.get(SIDE)?.child?.phase).toBe('ready')
    )
    await rig.store.setUserConversationName(SIDE, 'Fix PR checks', 'rename')
    expect(await attachRig(host, HOME, 'thread-home', botLocation)).toMatchObject({ ok: true })
    await host.setSessionTabVisibility(HOME, true)

    const bot = makeBot(HOME)
    const run = createCoordRun(db, 'side work', SIDE)
    const task = db.createTask({ runId: run.id, spec: 'fix ci', taskTitle: 'Fix CI job' })
    const dispatch = addDispatch(db, task.id, 'term_worker')
    // Unread report already pointed at the deleted side chat must repoint for Home Chat.
    const report = db.insertMessage({
      runId: run.id,
      from: 'term_worker',
      to: dispatchReportMailbox(db, dispatch),
      subject: 'CI fixed',
      type: 'worker_done'
    })
    db.db.prepare("UPDATE messages SET delivered_at = datetime('now') WHERE id = ?").run(report.id)

    const added = itemsStore.add(
      {
        ownerBotId: bot.id,
        chatId: SIDE,
        title: 'Keep PR green',
        status: 'working',
        source: { kind: 'chat', title: 'Fix PR checks' },
        links: [{ kind: 'automation', ref: 'auto-watch-1' }]
      },
      { kind: 'bot', botId: bot.id, chatId: SIDE }
    )
    const item = itemsStore.get(added.uid)!
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow automation fixture with the fields handOverItemLinkedAutomations reads.
    const automation = {
      id: 'auto-watch-1',
      name: 'Watch PR #42',
      prompt: 'Check PR #42',
      enabled: true,
      bot: {
        botId: bot.id,
        runsIn: 'chat',
        resultsTo: 'chat',
        chat: { sessionId: SIDE, title: 'Fix PR checks' }
      },
      createdAt: 1,
      updatedAt: 1
    } as unknown as Automation
    const updatedBatches: { id: string; updates: Partial<Automation> }[][] = []
    const notified: [string, string][] = []

    const runtime = asRuntime({
      ensureStructuredAgentSessionHost: async () => {},
      bots: { list: () => [bot], setChatSession: vi.fn() },
      getOrchestrationDb: () => db!,
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
      botItems: { existingStore: async () => asyncItemsRemote(itemsStore!) },
      listAutomations: () => [automation],
      updateAutomations: vi.fn(async (entries: { id: string; updates: Partial<Automation> }[]) => {
        updatedBatches.push(entries)
        return entries.map((entry) => ({
          id: entry.id,
          automation: { ...automation, ...entry.updates }
        }))
      }),
      notifyMessageArrived: (to: string, type: string) => notified.push([to, type])
    })

    // A refused delete commit must not move Runs/automations or post a deleted notice to Home Chat.
    vi.spyOn(rig.store, 'forgetChat').mockRejectedValueOnce(new Error('journal write failed'))
    expect(await deleteOrcaChat(runtime, SIDE)).toEqual({
      outcome: 'refused',
      reason: 'unavailable'
    })
    expect([
      !!rig.store.getRecord(SIDE),
      currentRunCoordinatorOrcaSessionId(db.getRun(run.id)!),
      updatedBatches.length,
      messagesFor(db, HOME).length,
      notified.length
    ]).toEqual([true, SIDE, 0, 0, 0])

    expect(await deleteOrcaChat(runtime, SIDE)).toEqual({ outcome: 'deleted' })

    // Run moved to Home Chat (not unbound) and unread report repointed.
    expect(currentRunCoordinatorOrcaSessionId(db.getRun(run.id)!)).toBe(HOME)
    expect(db.getMessageById(report.id)).toMatchObject({ read: 0, delivered_at: null })

    // Chat-bound automation without homeIfGone was retargeted to Home Chat in one batch call.
    const retargeted = updatedBatches[0]?.[0]
    expect(updatedBatches.map((b) => b.length)).toEqual([1])
    expect(retargeted).toMatchObject({
      id: 'auto-watch-1',
      updates: { bot: { botId: bot.id, runsIn: 'chat', resultsTo: 'chat' } }
    })
    expect(retargeted?.updates.bot?.chat).toBeUndefined()

    // One custody notice arrived in Home Chat naming the deleted side chat, item, worker, and wait.
    const [notice, ...rest] = messagesFor(db, HOME)
    expect(rest).toEqual([])
    expect([notice?.from_handle, notice?.type]).toEqual([BOT_SIDE_CHAT_NOTICE_SENDER, 'status'])
    expect(notice?.subject).toContain('Fix PR checks')
    expect(
      [`#${item.number}`, `dispatch:${dispatch.id}`, 'Watch PR #42'].every((s) =>
        notice?.body.includes(s)
      )
    ).toBe(true)
    expect(notified).toEqual([[formatOrcaSessionAddress(HOME), 'status']])
  })

  it('stays silent when deleting a finished bot side chat with no active Runs or open items, and still unbinds Runs for non-bot user chats', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'orca-side-chat-quiet-'))
    db = new OrchestrationDb(join(tmpDir, 'orchestration.db'))
    itemsStore = BotItemsStore.open(join(tmpDir, 'bot-items.sqlite'))

    const botLocation: AgentSessionExecutionLocation = {
      executionHostId: LOCAL_EXECUTION_HOST_ID,
      wslDistro: null,
      workspaceId: folderWorkspaceKey(HOME_FOLDER_ID),
      workspaceKind: 'folder'
    }
    // Case 1: finished bot side chat (only a settled dispatch + done item) stays silent.
    rig = await createQueuedMessageTestRig({
      sessionId: IDLE_SIDE,
      location: botLocation
    })
    setStructuredAgentSessionHost(rig.host)
    await eventually(() =>
      expect(rig!.host.collaboratorsForTests().sessions.get(IDLE_SIDE)?.child?.phase).toBe('ready')
    )
    expect(await attachRig(rig.host, HOME, 'thread-home-quiet', botLocation)).toMatchObject({
      ok: true
    })
    await rig.host.setSessionTabVisibility(HOME, true)

    const bot = makeBot(HOME)
    const finishedRun = createCoordRun(db, 'already done', IDLE_SIDE)
    const finishedTask = db.createTask({ runId: finishedRun.id, spec: 'done work' })
    const finishedDispatch = addDispatch(db, finishedTask.id, 'term_done')
    db.db
      .prepare("UPDATE dispatch_contexts SET status = 'completed' WHERE id = ?")
      .run(finishedDispatch.id)
    db.db.prepare("UPDATE tasks SET status = 'completed' WHERE id = ?").run(finishedTask.id)
    const addedDone = itemsStore.add(
      {
        ownerBotId: bot.id,
        chatId: IDLE_SIDE,
        title: 'Finished lane',
        status: 'working',
        source: { kind: 'chat', title: null },
        links: []
      },
      { kind: 'bot', botId: bot.id, chatId: IDLE_SIDE }
    )
    itemsStore.close(addedDone.uid, 'done', 'merged', {
      kind: 'bot',
      botId: bot.id,
      chatId: IDLE_SIDE
    })

    const notified: [string, string][] = []
    const runtime = asRuntime({
      ensureStructuredAgentSessionHost: async () => {},
      bots: { list: () => [bot], setChatSession: vi.fn() },
      getOrchestrationDb: () => db!,
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
      botItems: { existingStore: async () => asyncItemsRemote(itemsStore!) },
      notifyMessageArrived: (to: string, type: string) => notified.push([to, type])
    })

    expect(await deleteOrcaChat(runtime, IDLE_SIDE)).toEqual({ outcome: 'deleted' })
    // Finished Runs with no active workers, unread mail, or pending questions unbind instead of accumulating on Home.
    expect(currentRunCoordinatorOrcaSessionId(db.getRun(finishedRun.id)!)).toBeNull()
    expect(messagesFor(db, HOME)).toEqual([])
    expect(notified).toEqual([])

    // Case 2: non-bot user chat deletion still retires/unbinds its Runs as before.
    expect(
      await attachRig(rig.host, OTHER_CHAT, 'thread-user-chat', {
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        wslDistro: null,
        workspaceId: 'regular-folder',
        workspaceKind: 'folder'
      })
    ).toMatchObject({ ok: true })
    const userRun = createCoordRun(db, 'user work', OTHER_CHAT)
    expect(await deleteOrcaChat(runtime, OTHER_CHAT)).toEqual({ outcome: 'deleted' })
    expect(currentRunCoordinatorOrcaSessionId(db.getRun(userRun.id)!)).toBeNull()
  })

  it('hands over active Runs on direct side-chat close and Home /new replacement without deadlocking or unbinding', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'orca-side-chat-close-replace-'))
    db = new OrchestrationDb(join(tmpDir, 'orchestration.db'))
    const bot = makeBot(HOME, 'claude')
    const records = new Map<string, ReturnType<typeof agentSessionConversationView>>([
      [HOME, botRecord(HOME, 'Home')],
      [SIDE, botRecord(SIDE, 'Review lane')]
    ])
    const clearedFrom = new Map<string, string>()
    const { host } = makeFakeHost(records, { clearedFrom })
    setStructuredAgentSessionHost(host)

    const sideRun = createCoordRun(db, 'side close work', SIDE)
    const sideTask = db.createTask({ runId: sideRun.id, spec: 'run checks' })
    addDispatch(db, sideTask.id, 'term_side')

    const notified: [string, string][] = []
    let currentBot = bot
    let flushCalls = 0
    const publishedTabs: string[] = []
    const runtime = asRuntime({
      bots: {
        list: () => [currentBot],
        setChatSession: async (_id: string, sessionId: string) => {
          currentBot = { ...currentBot, chatSessionId: sessionId }
          return currentBot
        }
      },
      flushBotStore: async () => {
        flushCalls += 1
        if (flushCalls === 1) {
          throw new Error('disk full')
        }
      },
      publishStructuredAgentSessionTab: async ({ sessionId }: { sessionId: string }) => {
        publishedTabs.push(sessionId)
      },
      getOrchestrationDb: () => db!,
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
      ensureStructuredAgentSessionHost: async () => {},
      currentLocalStructuredSessionPresentation: () => null,
      captureStructuredAgentSessionPresentation: () => ({ raw: null, saved: [] }),
      retireStructuredAgentSessionTabFromSnapshot: () => {},
      removeCapturedStructuredSessionSavedTabs: () => {},
      notifyMessageArrived: (to: string, type: string) => notified.push([to, type])
    })

    // 1. Direct closeStructuredAgentSessionChild on a bot side chat hands over its Run to Home Chat.
    const closed = await closeStructuredAgentSessionChild(SIDE, { runtime })
    expect(closed.stopped).toBe(true)
    expect(currentRunCoordinatorOrcaSessionId(db.getRun(sideRun.id)!)).toBe(HOME)
    expect(messagesFor(db, HOME)).toHaveLength(1)
    expect(messagesFor(db, HOME)[0]?.subject).toContain('Review lane')

    // 2. Home /new replacement hands over active Runs from old Home to the new Home Chat.
    const chats = botChatSessions({
      bots: runtime.bots,
      host: async () =>
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test host stub for botChatSessions.reset.
        ({
          ...host,
          serialize: async (_id: string, fn: () => Promise<void>) => fn(),
          setUserConversationName: async () => {}
        }) as never,
      createChat: async (_b, sessionId) => {
        records.set(sessionId, botRecord(sessionId))
      },
      showTab: async () => {},
      closeChat: (sessionId) =>
        closeReplacedBotChat(runtime, sessionId, undefined, { deferRunHandover: true }),
      dropUnreadMail: async (b, replaced, next) => {
        if (next) {
          await handOverReplacedBotChatRuns(runtime, b, replaced, next)
        }
      }
    })

    // 2a. If flushing the new Home fails, bot.chatSessionId rolls back, flushes rollback, and keeps Runs intact.
    await expect(chats.reset(bot.id)).rejects.toThrow('disk full')
    expect(currentBot.chatSessionId).toBe(HOME)
    expect(flushCalls).toBe(2)
    expect(publishedTabs).toContain(HOME)
    expect(currentRunCoordinatorOrcaSessionId(db.getRun(sideRun.id)!)).toBe(HOME)
    expect(await chats.ensure(bot.id)).toBe(HOME)

    // 2b. A Run awaiting another bot's answer stays active and hands over rather than being retired.
    const askRun = createCoordRun(db, 'awaiting bot answer', HOME)
    db.admitBotRequest({
      rootKey: 'root-ask',
      fromBotId: bot.id,
      toBotId: 'bot-peer',
      purpose: 'question',
      depth: 1,
      record: '{}',
      message: {
        from: `run:${askRun.id}`,
        to: 'session:peer-home',
        subject: 'Status?',
        body: 'Ready?',
        type: 'question'
      }
    })

    // 2c. Once flush succeeds, Home /new hands over active Runs (including outgoing-question Runs) to the new Home.
    const nextHome = await chats.reset(bot.id)
    expect(currentRunCoordinatorOrcaSessionId(db.getRun(askRun.id)!)).toBe(nextHome)
    expect(isOrcaSessionId(nextHome)).toBe(true)
    if (!isOrcaSessionId(nextHome)) {
      throw new Error('expected OrcaSessionId')
    }
    expect(nextHome).not.toBe(HOME)
    expect(currentRunCoordinatorOrcaSessionId(db.getRun(sideRun.id)!)).toBe(nextHome)
    const nextHomeMessages = messagesFor(db, nextHome)
    expect(nextHomeMessages).toHaveLength(1)
    expect(nextHomeMessages[0]?.subject).toContain('Inherited active work')
    expect(notified.at(-1)).toEqual([formatOrcaSessionAddress(nextHome), 'status'])

    // 3. Direct close of a /clear'd side chat resolves its canonical root for open items,
    //    retargets all >10 chat-bound automations, stays idempotent on repeat handover,
    //    and skipBotHandover/withoutBotHandover stay silent.
    const CLEARED_ROOT = testOrcaSessionId('7b0c4c55-1f7e-4c55-9d43-1b1a8c3c1205')
    const CLEARED_CHILD = testOrcaSessionId('7b0c4c55-1f7e-4c55-9d43-1b1a8c3c1206')
    clearedFrom.set(CLEARED_CHILD, CLEARED_ROOT)
    records.set(CLEARED_CHILD, botRecord(CLEARED_CHILD, 'Cleared lane'))
    itemsStore = BotItemsStore.open(join(tmpDir, 'bot-items-direct.sqlite'))
    const createdItem = itemsStore.add(
      {
        title: 'Track cleared lane follow-up',
        status: 'working',
        ownerBotId: bot.id,
        chatId: CLEARED_ROOT,
        source: { kind: 'chat', title: 'Cleared lane' },
        links: [{ kind: 'automation', ref: 'auto-cleared-11' }]
      },
      { kind: 'bot', botId: bot.id, chatId: CLEARED_ROOT }
    )
    expect(createdItem.uid).toBeTruthy()
    const botCfg = {
      botId: bot.id,
      runsIn: 'chat' as const,
      chat: { sessionId: CLEARED_ROOT, homeIfGone: false }
    }
    const elevenAutos = [
      ...Array.from({ length: 11 }, (_, idx) => ({
        id: `auto-cleared-${idx + 1}`,
        name: `Wait #${idx + 1}`,
        enabled: true,
        bot: botCfg
      })),
      { id: 'auto-cleared-paused', name: 'Paused wait', enabled: false, bot: botCfg }
    ]
    const batchCalls: { id: string; updates: { bot?: unknown } }[][] = []
    Object.assign(runtime, {
      botItems: { existingStore: async () => asyncItemsRemote(itemsStore!) },
      listAutomations: () => elevenAutos,
      updateAutomations: async (entries: { id: string; updates: { bot?: unknown } }[]) => {
        batchCalls.push(entries)
        return entries.map((e) => ({ id: e.id, automation: e }))
      }
    })
    const beforeClearedCount = messagesFor(db, nextHome).length
    expect((await closeStructuredAgentSessionChild(CLEARED_CHILD, { runtime })).stopped).toBe(true)
    expect(batchCalls).toHaveLength(1)
    expect(batchCalls[0]).toHaveLength(12)
    expect(batchCalls[0]?.[11]).toEqual({
      id: 'auto-cleared-paused',
      updates: { bot: { botId: bot.id, runsIn: 'chat' } }
    })
    const afterCleared = messagesFor(db, nextHome)
    expect(afterCleared).toHaveLength(beforeClearedCount + 1)
    expect(afterCleared.at(-1)?.body).toContain(`chat:${CLEARED_ROOT}`)
    expect(afterCleared.at(-1)?.body).toContain('Track cleared lane follow-up')
    expect(afterCleared.at(-1)?.body).not.toContain('Paused wait')

    // Repeating handover while unread is idempotent; once Home reads it, a subsequent close notifies again.
    const clearedReq = {
      sessionIds: [CLEARED_ROOT],
      chatId: CLEARED_ROOT,
      reason: 'closed' as const
    }
    expect(
      (await handOverBotChatToHome(runtime, currentBot, { ...clearedReq, reason: 'deleted' }))
        .notified
    ).toBe(false)
    expect(messagesFor(db, nextHome)).toHaveLength(beforeClearedCount + 1)
    db.markAsRead([afterCleared.at(-1)!.id], { kind: 'session', sessionId: nextHome })
    expect((await handOverBotChatToHome(runtime, currentBot, clearedReq)).notified).toBe(true)
    expect(messagesFor(db, nextHome)).toHaveLength(beforeClearedCount + 2)

    // Finished-only close unbinds finished Runs silently; >10 active Runs all move while finished Run unbinds.
    const liveDb = db
    const finChat = testOrcaSessionId('7b0c4c55-1f7e-4c55-9d43-1b1a8c3c1215')
    const finRun = createCoordRun(liveDb, 'already done', finChat)
    const closedFin = await handOverBotChatToHome(runtime, currentBot, {
      sessionIds: [finChat],
      chatId: finChat,
      reason: 'closed'
    })
    expect(closedFin.notified).toBe(false)
    expect(liveDb.getRun(finRun.id)?.coordinator_orca_session_id).toBeNull()

    const manyChat = testOrcaSessionId('7b0c4c55-1f7e-4c55-9d43-1b1a8c3c1216')
    const activeIds = Array.from({ length: 12 }, (_, idx) => {
      const r = createCoordRun(liveDb, `active ${idx}`, manyChat)
      const t = liveDb.createTask({ runId: r.id, spec: `task ${idx}` })
      addDispatch(liveDb, t.id, `term_many_${idx}`)
      return r.id
    })
    const reservedRemoteRun = createCoordRun(liveDb, 'reserved remote start', manyChat)
    const reservedRemoteTask = liveDb.createTask({ runId: reservedRemoteRun.id, spec: 'remote' })
    liveDb.db
      .prepare(
        `INSERT INTO remote_run_links (conversation_id, run_id, environment_id, peer_fingerprint, home_fingerprint, state)
         VALUES ('conv_1', ?, 'env_1', 'peer_fp', 'home_fp', 'open')`
      )
      .run(reservedRemoteRun.id)
    liveDb.db
      .prepare(
        `INSERT INTO remote_placements (task_id, run_id, environment_id, conversation_id, state, request_key, prior_task_status, creator_orca_session_id)
         VALUES (?, ?, 'env_1', 'conv_1', 'reserved', 'req_1', 'pending', ?)`
      )
      .run(reservedRemoteTask.id, reservedRemoteRun.id, manyChat)
    const staleRun = createCoordRun(liveDb, 'stale alongside 12 active', manyChat)
    const manyMoved = await handOverBotChatToHome(runtime, currentBot, {
      sessionIds: [manyChat],
      chatId: manyChat,
      reason: 'closed'
    })
    expect(manyMoved.handedOver).toBe(true)
    expect(
      [...activeIds, reservedRemoteRun.id].every(
        (id) => liveDb.getRun(id)?.coordinator_orca_session_id === nextHome
      )
    ).toBe(true)
    expect(liveDb.getRun(staleRun.id)?.coordinator_orca_session_id).toBeNull()

    const suppressed = await withoutBotHandover(bot.id, () =>
      handOverBotChatToHome(runtime, currentBot, clearedReq)
    )
    expect(suppressed).toEqual({ handedOver: false, targetSessionId: null, notified: false })
  })

  it('notifies Home Chat once on unrecovered side-chat turn failure, deduplicates while unread, and stays silent on auto-resuming usage-limit pauses', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'orca-side-chat-failure-'))
    db = new OrchestrationDb(join(tmpDir, 'orchestration.db'))
    itemsStore = BotItemsStore.open(join(tmpDir, 'bot-items.sqlite'))
    const bot = makeBot(HOME, 'claude')

    const records = new Map<string, ReturnType<typeof agentSessionConversationView>>([
      [HOME, botRecord(HOME, 'Home')],
      [SIDE, botRecord(SIDE, 'Deploy lane')],
      [IDLE_SIDE, botRecord(IDLE_SIDE, 'Idle lane')]
    ])
    const addedFailure = itemsStore.add(
      {
        ownerBotId: bot.id,
        chatId: SIDE,
        title: 'Ship release candidate',
        status: 'working',
        source: { kind: 'chat', title: 'Deploy lane' },
        links: []
      },
      { kind: 'bot', botId: bot.id, chatId: SIDE }
    )
    const item = itemsStore.get(addedFailure.uid)!

    const notified: [string, string][] = []
    const runtime = asRuntime({
      bots: { list: () => [bot], setChatSession: vi.fn() },
      getOrchestrationDb: () => db!,
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
      botItems: { existingStore: async () => asyncItemsRemote(itemsStore!) },
      ensureStructuredAgentSessionHost: async () => {},
      notifyMessageArrived: (to: string, type: string) => notified.push([to, type])
    })

    const turnFailure = (
      sessionId: string,
      turnId: string,
      failureKind: 'usageLimitReached' | 'providerError',
      text: string
    ): StructuredAgentSessionRequestFailure => {
      const ts = 1_800_000_000_000
      return {
        sessionId,
        agent: 'codex',
        kind: 'turn',
        id: turnId,
        outcome: 'failure',
        read: async () =>
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow journal snapshot with the fields readChatRequestFailure reads.
          ({
            sessionId,
            items: [
              {
                itemId: turnId,
                observedAt: ts,
                body: {
                  kind: 'turn',
                  turnId,
                  state: 'completed',
                  outcome: 'failure',
                  startedAt: ts,
                  completedAt: ts + 100
                }
              },
              {
                itemId: `${turnId}:status`,
                observedAt: ts + 100,
                turnScope: { kind: 'turn', turnItemId: turnId },
                body: {
                  kind: 'status',
                  tone: 'error',
                  text,
                  failure: { kind: failureKind }
                }
              }
            ],
            submissions: []
          }) as unknown as AgentJournalSnapshot
      }
    }

    // 1-2b. Scheduled, room-waiting, and already-recovered quota pauses MUST stay completely silent.
    for (const [id, opts] of [
      [
        'turn-quota-1',
        {
          usageLimitState: {
            state: 'scheduled' as const,
            turnItemId: 'turn-quota-1',
            resetsAt: 1_800_000_060_000
          },
          usageLimitDisposition: 'pending' as const
        }
      ],
      ['turn-quota-2', { usageLimitState: undefined, usageLimitDisposition: 'pending' as const }],
      [
        'turn-quota-recovered',
        {
          usageLimitState: undefined,
          usageLimitDisposition: 'ended' as const,
          statusSummary: { status: 'working' as const }
        }
      ],
      [
        'turn-quota-attention',
        {
          usageLimitState: undefined,
          usageLimitDisposition: 'ended' as const,
          statusSummary: { status: 'attention' as const }
        }
      ]
    ] as const) {
      setStructuredAgentSessionHost(makeFakeHost(records, opts).host)
      await settleBotRequestFailure(
        runtime,
        turnFailure(SIDE, id, 'usageLimitReached', 'Usage limit reached')
      )
    }
    expect(messagesFor(db, HOME)).toEqual([])

    // 3. Idle side chat (no open items, no active Runs) failing a turn stays silent.
    setStructuredAgentSessionHost(
      makeFakeHost(records, {
        usageLimitState: undefined,
        usageLimitDisposition: 'ended',
        statusSummary: { status: 'idle', turnOutcome: 'failure' }
      }).host
    )
    await settleBotRequestFailure(
      runtime,
      turnFailure(IDLE_SIDE, 'turn-idle-1', 'providerError', 'Context window exceeded')
    )
    expect(messagesFor(db, HOME)).toEqual([])

    // 4. Home Chat failing its own turn never self-notifies.
    await settleBotRequestFailure(
      runtime,
      turnFailure(HOME, 'turn-home-1', 'providerError', 'Provider crashed')
    )
    expect(messagesFor(db, HOME)).toEqual([])

    // 5-6. Concurrent unrecovered failures on a side chat holding an open item notify Home ONCE.
    await Promise.all([
      settleBotRequestFailure(
        runtime,
        turnFailure(SIDE, 'turn-err-1', 'providerError', 'Context window exceeded')
      ),
      settleBotRequestFailure(
        runtime,
        turnFailure(SIDE, 'turn-err-2', 'providerError', 'Second failure')
      )
    ])
    expect(messagesFor(db, HOME)).toHaveLength(1)
    expect(messagesFor(db, HOME)[0]).toMatchObject({
      from_handle: BOT_SIDE_CHAT_NOTICE_SENDER,
      type: 'escalation',
      priority: 'high'
    })
    expect(messagesFor(db, HOME)[0]?.subject).toContain('Deploy lane')
    expect(messagesFor(db, HOME)[0]?.body).toContain('Context window exceeded')
    expect(messagesFor(db, HOME)[0]?.body).toContain(`#${item.number}`)
    expect(notified).toEqual([[formatOrcaSessionAddress(HOME), 'escalation']])

    // 7. Once Home Chat reads the first notice, a non-auto-resuming usage limit notifies once.
    db.markAsRead([messagesFor(db, HOME)[0]!.id], { kind: 'session', sessionId: HOME })
    setStructuredAgentSessionHost(
      makeFakeHost(records, {
        usageLimitState: { state: 'off', turnItemId: 'turn-quota-off' },
        usageLimitDisposition: 'ended'
      }).host
    )
    await settleBotRequestFailure(
      runtime,
      turnFailure(
        SIDE,
        'turn-quota-off',
        'usageLimitReached',
        'Usage limit reached (auto-continue off)'
      )
    )
    expect(messagesFor(db, HOME)).toHaveLength(2)
    expect(messagesFor(db, HOME)[1]?.body).toContain('Usage limit reached (auto-continue off)')

    // 8. A side chat holding only an active paired-server worker (remote_dispatches) still alerts.
    const remoteRun = db.createRun({
      objective: 'paired worker',
      coordinatorHandle: null,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: IDLE_SIDE
    })
    const remoteTask = db.createTask({ runId: remoteRun.id, spec: 'remote task' })
    db.db
      .prepare(
        `INSERT INTO remote_dispatches (dispatch_id, conversation_id, run_id, environment_id, task_id, status, creator_orca_session_id)
         VALUES (?, ?, ?, ?, ?, 'dispatched', ?)`
      )
      .run('ctx_remote_1', 'conv_remote_1', remoteRun.id, 'env_paired_1', remoteTask.id, IDLE_SIDE)
    await settleBotRequestFailure(
      runtime,
      turnFailure(IDLE_SIDE, 'turn-remote-1', 'providerError', 'Remote coordinator crashed')
    )
    expect(messagesFor(db, HOME)).toHaveLength(3)
    expect(messagesFor(db, HOME)[2]?.body).toContain('dispatch:ctx_remote_1')
  })
})

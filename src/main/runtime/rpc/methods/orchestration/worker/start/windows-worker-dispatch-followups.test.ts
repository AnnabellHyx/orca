import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentLaunchModeReceipt } from '../../../../../../../shared/agent-launch/contracts/agent-launch-intent'
import type { AgentPermissionChoice } from '../../../../../../../shared/agent-launch/permissions/tui-agent-permission-choice'
import { planStartupWithPromptCandidate } from '../../../../../../../shared/agent-launch/startup/startup-line-prompt-carry'
import { tokenizeStartupCommand } from '../../../../../../../shared/agent-launch/startup/tui-agent-startup-shell'
import type { AgentStatusIpcPayload } from '../../../../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import * as appEnvironment from '../../../../../../../shared/app-lifecycle/app-environment'
import {
  antigravityOrchestrationSandboxBypassRule,
  windowsSandboxCliEscalationRule
} from '../../../../../../../shared/cli/windows-sandbox-cli-escalation'
import { buildWindowsDispatchBriefPointer } from '../../../../../../../shared/orchestration/workers/dispatch-brief-pointer'
import { OrcaRuntimeService } from '../../../../../orca-runtime'
import { OrchestrationDb } from '../../../../../orchestration/db/orchestration-db'
import { deliverStoredDispatchBrief } from '../../../../../orchestration/workers/launch/dispatch-brief-delivery'
import { buildWindowsDispatchBriefPointerWithHint } from '../../../../../orchestration/workers/launch/windows-brief-pointer-sandbox-hint'
import { TerminalWorkerTurnStops } from '../../../../../orchestration/workers/turn-stops/terminal-worker-turn-stops'
import { createWorkerLaunchReceipt } from './launch/worker-launch-preferences'
import { resolveWindowsWorkerStartupPrompt } from './launch/windows-worker-startup-prompt'
import { EXISTING_WORKTREE_SETUP } from './placement/worker-start-agent-placement'
import { createCarriedWorkerReadiness } from './readiness/carried-worker-readiness'
import { deliverWorkerDispatchPreamble } from './readiness/deliver-worker-dispatch-preamble'
import { handOverWhenReady } from './readiness/placed-worker-readiness'
import { deliverAndSettleWorkerStartReadiness } from './readiness/worker-start-readiness-settlement'
import { cancelWorkerStartWait } from './readiness/worker-start-waits'

const FIXED_TEST_TIME_MS = 1_767_225_600_000
const DISPATCH_ID = 'ctx_7a1e3c9b4d2f'
const EXPECTED_POINTER =
  'You are a worker started by Orca, the multi-agent IDE you are running in. Get your task from Orca by running `orca orchestration brief --dispatch ctx_7a1e3c9b4d2f`, then follow it.'

const TERMINAL_MODE: AgentLaunchModeReceipt = {
  mode: 'terminal',
  preferred: 'terminal',
  reason: 'requested',
  detail: 'Terminal launch selected.'
}

function makeWindowsStore(overrides?: {
  agentPermissionDefault?: AgentPermissionChoice
  agentPermissionOverrides?: Partial<
    Record<'codex' | 'antigravity' | 'claude', AgentPermissionChoice>
  >
}) {
  const worktreePath = 'C:\\Users\\alice\\repo'
  const repo = {
    id: 'repo_1',
    path: worktreePath,
    displayName: 'repo',
    connectionId: null
  }
  return {
    getSettings: () => ({
      workspaceDir: 'C:\\Users\\alice\\workspaces',
      nestWorkspaces: false,
      refreshLocalBaseRefOnWorktreeCreate: false,
      branchPrefix: '',
      branchPrefixCustom: '',
      ...(overrides?.agentPermissionDefault
        ? { agentPermissionDefault: overrides.agentPermissionDefault }
        : {}),
      ...(overrides?.agentPermissionOverrides
        ? { agentPermissionOverrides: overrides.agentPermissionOverrides }
        : {})
    }),
    getRepo: () => repo,
    getRepos: () => [repo],
    getFolderWorkspace: () => null,
    getWorktreeMeta: () => undefined,
    getAllWorktreeMeta: () => ({}),
    getGitHubCache: () => ({})
  }
}

describe('Windows worker task delivery follow-ups (STA-22777)', () => {
  const openDbs: OrchestrationDb[] = []
  const activeWaits: string[] = []

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    while (activeWaits.length > 0) {
      const dispatchId = activeWaits.pop()
      if (dispatchId) {
        cancelWorkerStartWait(dispatchId)
      }
    }
    while (openDbs.length > 0) {
      openDbs.pop()?.close()
    }
  })

  it('keeps the pointer unchanged on Full access and adds the reused sandbox hint for sandboxed Codex and Antigravity workers', async () => {
    vi.spyOn(appEnvironment, 'hasAppEnvironment').mockReturnValue(true)
    vi.spyOn(appEnvironment, 'getAppEnvironment').mockReturnValue({
      ...appEnvironment.getAppEnvironment(),
      isPackaged: () => true
    })

    const runtimeWithStore = (overrides?: Parameters<typeof makeWindowsStore>[0]) => {
      const store = makeWindowsStore(overrides)
      const runtime = new OrcaRuntimeService(null)
      vi.spyOn(runtime, 'requireStore').mockReturnValue(
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture supplies only the store methods read by resolveWindowsWorkerStartupPrompt.
        store as unknown as ReturnType<OrcaRuntimeService['requireStore']>
      )
      vi.spyOn(runtime, 'showManagedWorktree').mockResolvedValue(
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture supplies only the worktree fields read by resolveWindowsWorkerStartupPrompt.
        {
          id: 'repo_1::C:\\Users\\alice\\repo',
          repoId: 'repo_1',
          path: 'C:\\Users\\alice\\repo'
        } as Awaited<ReturnType<OrcaRuntimeService['showManagedWorktree']>>
      )
      return runtime
    }

    const baseArgs = {
      dispatchId: DISPATCH_ID,
      mode: TERMINAL_MODE,
      reusesTerminal: false,
      retainedChat: false,
      resolvedWorktree: { id: 'repo_1::C:\\Users\\alice\\repo', repoId: 'repo_1' },
      creationTarget: undefined,
      devMode: false,
      platform: 'win32' as const
    }

    // Default Full-access workers get the exact unchanged pointer.
    await expect(
      resolveWindowsWorkerStartupPrompt({
        ...baseArgs,
        runtime: runtimeWithStore({ agentPermissionDefault: 'full-access' }),
        agent: 'codex'
      })
    ).resolves.toBe(EXPECTED_POINTER)
    await expect(
      resolveWindowsWorkerStartupPrompt({
        ...baseArgs,
        runtime: runtimeWithStore({ agentPermissionDefault: 'full-access' }),
        agent: 'antigravity'
      })
    ).resolves.toBe(EXPECTED_POINTER)

    // Non-Full-access Codex gets the reused windows-sandbox-cli-escalation sentence.
    const expectedSandboxedCodex = `${EXPECTED_POINTER} ${windowsSandboxCliEscalationRule('orca', 'worker_done')}`
    await expect(
      resolveWindowsWorkerStartupPrompt({
        ...baseArgs,
        runtime: runtimeWithStore({ agentPermissionDefault: 'ask' }),
        agent: 'codex'
      })
    ).resolves.toBe(expectedSandboxedCodex)

    // Non-Full-access Antigravity gets the closed-list BypassSandbox sentence.
    const expectedSandboxedAgy = `${EXPECTED_POINTER} ${antigravityOrchestrationSandboxBypassRule('orca', ['brief', 'check', 'ask', 'send', 'task-update', 'reply'])}`
    await expect(
      resolveWindowsWorkerStartupPrompt({
        ...baseArgs,
        runtime: runtimeWithStore({ agentPermissionDefault: 'auto' }),
        agent: 'antigravity'
      })
    ).resolves.toBe(expectedSandboxedAgy)

    // Hinted pointers carry and tokenize cleanly on PowerShell and cmd.exe.
    for (const [agent, hintedPointer] of [
      ['codex', expectedSandboxedCodex],
      ['antigravity', expectedSandboxedAgy]
    ] as const) {
      for (const shell of ['powershell', 'cmd'] as const) {
        const offered = planStartupWithPromptCandidate(
          {
            agent,
            cmdOverrides: {},
            platform: 'win32',
            shell,
            suppressStartupUpdatePrompt: true
          },
          hintedPointer,
          // Native Windows hosts never prove agent-in-front, so launch-line carry keeps the pointer.
          { provesAgentInFront: false }
        )
        expect(offered.promptCarried).toBe(true)
        const tokenized = tokenizeStartupCommand(offered.plan!.launchCommand, shell)
        expect(tokenized.ok).toBe(true)
        if (tokenized.ok) {
          expect(tokenized.tokens).toContain(hintedPointer)
          const idx = tokenized.tokens.indexOf(hintedPointer)
          expect(tokenized.spans[idx]?.divergesFromShell).toBe(false)
        }
      }
    }

    // Paste path on native Windows also adds the escalation hint only when not on Full access.
    const db = new OrchestrationDb(':memory:')
    openDbs.push(db)
    const run = db.createRun({
      objective: 'Paste hint test',
      coordinatorHandle: 'term_coord',
      coordinatorPaneKey: 'tab_c:leaf_c'
    })
    const { task, dispatch } = db.createStartingWorkerDispatch({
      creator: { kind: 'terminal', handle: 'term_coord', paneKey: 'tab_c:leaf_c' },
      maxDepth: 4,
      taskSpec: 'Sandboxed paste task',
      taskRunId: run.id,
      startOptions: { agent: 'codex' },
      runtimeEpoch: 'epoch_1'
    })
    db.prepareStartingWorkerAuthority({
      dispatchId: dispatch.id,
      handle: 'term_worker',
      paneKey: 'tab_w:leaf_w',
      processIncarnation: 'inc_1',
      worktreeId: 'repo_1::C:\\Users\\alice\\repo',
      effects: [],
      setupState: 'not_applicable',
      terminalOwnership: 'created'
    })

    const runtime = runtimeWithStore({ agentPermissionDefault: 'ask' })
    runtime.setOrchestrationDb(db)
    const sent: string[] = []
    vi.spyOn(runtime, 'sendTerminalAgentPrompt').mockImplementation(async (handle, prompt) => {
      sent.push(prompt)
      return { handle, accepted: true, bytesWritten: prompt.length }
    })
    vi.spyOn(runtime, 'getTerminalOrchestrationCliTarget').mockReturnValue({
      cliCommand: 'orca',
      runsOnNativeWindows: true,
      runsInAntigravity: false,
      agent: 'codex'
    })

    const pasted = await deliverWorkerDispatchPreamble({
      runtime,
      db,
      structuredSession: null,
      terminalHandle: 'term_worker',
      dispatchId: dispatch.id,
      dispatchDepth: dispatch.depth,
      runId: run.id,
      taskId: task.id,
      taskSpec: task.spec,
      coordinatorHandle: 'term_coord',
      devMode: false,
      requestId: 'req_win_codex_sandboxed',
      launchedAgent: 'codex'
    })
    expect(pasted.usesBriefPointer).toBe(true)
    expect(sent).toEqual([
      buildWindowsDispatchBriefPointerWithHint(dispatch.id, 'orca', 'windows-codex')
    ])
  })

  it('requires brief_fetched_at before reporting ready on pasted pointer starts and notes unfetched briefs on turn stop', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(FIXED_TEST_TIME_MS)
    const db = new OrchestrationDb(':memory:')
    openDbs.push(db)
    const run = db.createRun({
      objective: 'Pointer paste readiness + unfetched stop note',
      coordinatorHandle: 'term_coord',
      coordinatorPaneKey: 'tab_c:leaf_c'
    })
    const { task, dispatch } = db.createStartingWorkerDispatch({
      creator: { kind: 'terminal', handle: 'term_coord', paneKey: 'tab_c:leaf_c' },
      maxDepth: 4,
      taskSpec: 'Run task after fetching brief',
      taskRunId: run.id,
      startOptions: { agent: 'codex' },
      runtimeEpoch: 'epoch_1'
    })
    db.prepareStartingWorkerAuthority({
      dispatchId: dispatch.id,
      handle: 'term_worker',
      paneKey: 'tab_w:leaf_w',
      processIncarnation: 'inc_1',
      worktreeId: 'repo_1::C:\\Users\\alice\\repo',
      effects: [],
      setupState: 'not_applicable',
      terminalOwnership: 'created'
    })

    const runtime = new OrcaRuntimeService(null)
    runtime.setOrchestrationDb(db)
    vi.spyOn(runtime, 'getTerminalOrchestrationCliTarget').mockReturnValue({
      cliCommand: 'orca',
      runsOnNativeWindows: true,
      runsInAntigravity: false,
      agent: 'codex'
    })
    // Even if sendTerminalAgentPrompt reports turn_started immediately, a pasted pointer without brief_fetched_at is not ready.
    vi.spyOn(runtime, 'sendTerminalAgentPrompt').mockResolvedValue({
      handle: 'term_worker',
      accepted: true,
      bytesWritten: 180,
      prompt: {
        requestId: 'req_paste_pointer',
        stages: ['input_accepted', 'turn_started'],
        provider: 'codex',
        observation: 'supported',
        processIncarnation: 'inc_1',
        generation: 1,
        baselineWorkingSequence: 0,
        baselineExplicitWorkingStartedAt: null
      }
    })
    vi.spyOn(runtime, 'reportUnconfirmedWorkerStart').mockResolvedValue(undefined)

    const settlePromise = deliverAndSettleWorkerStartReadiness({
      runtime,
      db,
      run,
      task,
      dispatchId: dispatch.id,
      dispatchDepth: dispatch.depth,
      structuredSession: null,
      terminalHandle: 'term_worker',
      coordinatorHandle: 'term_coord',
      devMode: false,
      requestId: 'req_paste_pointer',
      agent: 'codex',
      launchedAgent: 'codex',
      setupReceipt: EXISTING_WORKTREE_SETUP,
      launchReceipt: createWorkerLaunchReceipt({ agent: 'codex' }),
      mode: TERMINAL_MODE,
      timeoutMs: 10_000,
      readinessDeadline: FIXED_TEST_TIME_MS + 10_000,
      effects: [],
      terminalRevealWarning: undefined,
      onStage: () => undefined
    })

    await vi.advanceTimersByTimeAsync(30_000)
    const outcome = await settlePromise
    expect(outcome).toMatchObject({ state: 'outcome_unknown', turnStart: 'unobserved' })
    expect(db.getDispatchContextById(dispatch.id)?.brief_fetched_at).toBeNull()

    // When the worker ends Turn 1 without fetching its brief, TerminalWorkerTurnStops reports it plainly
    // and does not promote the start_unknown worker to ready.
    const hookRow: AgentStatusIpcPayload = {
      paneKey: 'tab_w:leaf_w',
      worktreeId: 'repo_1::C:\\Users\\alice\\repo',
      agentType: 'codex',
      state: 'done',
      prompt: buildWindowsDispatchBriefPointer(dispatch.id, 'orca'),
      connectionId: null,
      receivedAt: FIXED_TEST_TIME_MS + 20_000,
      stateStartedAt: FIXED_TEST_TIME_MS + 20_000,
      turnStartedAt: FIXED_TEST_TIME_MS + 1_000,
      lastAssistantMessage: 'Could not run orca orchestration brief.'
    }
    const stops = new TerminalWorkerTurnStops({
      getDb: () => db,
      isWaitingForMail: () => false,
      notify: () => undefined,
      readHookRow: (paneKey) => (paneKey === 'tab_w:leaf_w' ? hookRow : null),
      setTimer: (runTimer) => {
        runTimer()
        return { cancel: () => undefined }
      },
      getHandle: (paneKey) => (paneKey === 'tab_w:leaf_w' ? 'term_worker' : null),
      getProcessIncarnation: () => 'inc_1',
      readScreen: async () => ({
        handle: 'term_worker',
        status: 'running',
        tail: ['orca is not recognized'],
        truncated: false,
        nextCursor: null
      }),
      takeOpenApproval: async () => null,
      markApprovalReported: () => undefined
    })

    await stops.reportRestingPane('tab_w:leaf_w')
    const mail = db.db
      .prepare('SELECT body, payload FROM messages ORDER BY sequence ASC')
      .all()
      .map((row) => ({
        body: String(row.body),
        payload: row.payload === null ? null : String(row.payload)
      }))
    expect(mail).toHaveLength(1)
    expect(mail[0].body).toContain(
      'Worker never fetched its task brief (brief_fetched_at is null).'
    )
    expect(JSON.parse(mail[0].payload ?? '{}')).toMatchObject({ briefNotFetched: true })
    expect(db.getWorkerDispatch(dispatch.id)?.state).toBe('start_unknown')

    // Contrast: a legacy / non-pointer dispatch with brief_fetched_at === null does NOT get the unfetched-brief note.
    const legacyTask = db.createTask({ runId: run.id, spec: 'Non-pointer macOS task' })
    const legacyDispatch = db.createDispatchContext({
      taskId: legacyTask.id,
      assigneeHandle: 'term_legacy',
      assigneePaneKey: 'tab_l:leaf_l',
      creator: { kind: 'terminal', handle: 'term_coord', paneKey: 'tab_c:leaf_c' },
      maxDepth: 4
    })
    const legacyHookRow: AgentStatusIpcPayload = {
      ...hookRow,
      paneKey: 'tab_l:leaf_l',
      stateStartedAt: FIXED_TEST_TIME_MS + 30_000,
      lastAssistantMessage: 'Finished thinking.'
    }
    const legacyStops = new TerminalWorkerTurnStops({
      getDb: () => db,
      isWaitingForMail: () => false,
      notify: () => undefined,
      readHookRow: (paneKey) => (paneKey === 'tab_l:leaf_l' ? legacyHookRow : null),
      setTimer: (runTimer) => {
        runTimer()
        return { cancel: () => undefined }
      },
      getHandle: (paneKey) => (paneKey === 'tab_l:leaf_l' ? 'term_legacy' : null),
      getProcessIncarnation: () => 'inc_legacy',
      readScreen: async () => ({
        handle: 'term_legacy',
        status: 'running',
        tail: [],
        truncated: false,
        nextCursor: null
      }),
      takeOpenApproval: async () => null,
      markApprovalReported: () => undefined
    })
    await legacyStops.reportRestingPane('tab_l:leaf_l')
    const allMail = db.db
      .prepare('SELECT body FROM messages ORDER BY sequence ASC')
      .all()
      .map((row) => ({ body: String(row.body) }))
    const legacyMail = allMail.find((entry) => entry.body.includes('term_legacy'))
    expect(legacyMail).toBeDefined()
    expect(legacyMail!.body).not.toContain('brief_fetched_at')
    expect(db.getDispatchContextById(legacyDispatch.id)?.brief_fetched_at).toBeNull()
  })

  it('stamps brief_fetched_at and reaches ready when a worker calls brief from a scrubbed env (no token or no ORCA_* vars)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(FIXED_TEST_TIME_MS)

    for (const scrubbedCase of [
      {
        label: 'handle-only (KEY/TOKEN scrubbed)',
        ctx: { orchestrationCompatibilityEvidence: { terminalHandle: 'term_worker' } }
      },
      {
        label: 'handle + pane without launch token (filtered shell_environment_policy)',
        ctx: {
          orchestrationCompatibilityEvidence: {
            terminalHandle: 'term_worker',
            paneKey: 'tab_w:leaf_w'
          }
        }
      },
      {
        label: 'fully stripped ORCA_* env (Windows core inherit)',
        ctx: {}
      }
    ]) {
      const db = new OrchestrationDb(':memory:')
      openDbs.push(db)
      const run = db.createRun({
        objective: `Scrubbed env brief fetch: ${scrubbedCase.label}`,
        coordinatorHandle: 'term_coord',
        coordinatorPaneKey: 'tab_c:leaf_c'
      })
      const { task, dispatch } = db.createStartingWorkerDispatch({
        creator: { kind: 'terminal', handle: 'term_coord', paneKey: 'tab_c:leaf_c' },
        maxDepth: 4,
        taskSpec: 'Complete task from scrubbed env',
        taskRunId: run.id,
        startOptions: { agent: 'codex' },
        runtimeEpoch: 'epoch_1'
      })
      activeWaits.push(dispatch.id)
      db.prepareStartingWorkerAuthority({
        dispatchId: dispatch.id,
        handle: 'term_worker',
        paneKey: 'tab_w:leaf_w',
        processIncarnation: 'inc_1',
        worktreeId: 'repo_1::C:\\Users\\alice\\repo',
        effects: [],
        setupState: 'not_applicable',
        terminalOwnership: 'created'
      })

      const runtime = new OrcaRuntimeService(null)
      runtime.setOrchestrationDb(db)
      vi.spyOn(runtime, 'getTerminalOrchestrationCliTarget').mockReturnValue({
        cliCommand: 'orca',
        runsOnNativeWindows: true,
        runsInAntigravity: false,
        agent: 'codex'
      })
      vi.spyOn(runtime, 'getTerminalPaneKey').mockImplementation((handle) =>
        handle === 'term_worker' ? 'tab_w:leaf_w' : null
      )
      vi.spyOn(runtime, 'verifyOrchestrationCompatibilityCaller').mockReturnValue(null)
      vi.spyOn(runtime, 'waitForTerminal').mockImplementation(
        (_handle, opts) =>
          new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => reject(new Error('request_aborted')), {
              once: true
            })
          })
      )
      vi.spyOn(runtime, 'getTerminalPromptRequestBinding').mockReturnValue({
        ptyId: 'pty_1',
        processIncarnation: 'inc_1',
        generation: 1
      })
      vi.spyOn(runtime, 'observeTerminalAgentPrompt').mockImplementation(
        (_handle, _prompt, _timeoutMs, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('request_aborted')), {
              once: true
            })
          })
      )

      const requestId = `req_scrubbed_${dispatch.id}`
      const carried = createCarriedWorkerReadiness({
        runtime,
        db,
        dispatchId: dispatch.id,
        handle: 'term_worker',
        agent: 'codex',
        requestId
      })
      const launchReceipt = createWorkerLaunchReceipt({ agent: 'codex' })
      const startedAt = Date.now()
      const effects: Parameters<typeof deliverAndSettleWorkerStartReadiness>[0]['effects'] = []
      const readyPromise = handOverWhenReady({
        runtime,
        structuredSession: null,
        workerChat: false,
        setupStage: {
          db,
          dispatchId: dispatch.id,
          worktreeId: 'repo_1::C:\\Users\\alice\\repo',
          terminalHandle: 'term_worker',
          setup: EXISTING_WORKTREE_SETUP,
          effects
        },
        readiness: {
          agent: 'codex',
          reusesTerminal: false,
          carriedPrompt: carried.carriedPrompt
        },
        timeoutMs: 10_000,
        readinessDeadline: startedAt + 10_000,
        launchedAt: startedAt,
        receipt: {
          runId: run.id,
          taskId: task.id,
          launch: launchReceipt,
          mode: TERMINAL_MODE,
          warning: undefined
        },
        onSetupFailed: () => undefined,
        handOver: (deliveryDeadline = startedAt + 10_000) =>
          deliverAndSettleWorkerStartReadiness({
            runtime,
            db,
            run,
            task,
            dispatchId: dispatch.id,
            dispatchDepth: dispatch.depth,
            structuredSession: null,
            terminalHandle: 'term_worker',
            coordinatorHandle: 'term_coord',
            devMode: false,
            requestId,
            agent: 'codex',
            launchedAgent: 'codex',
            startupPromptCarried: true,
            carriedPromptDelivery: carried.promptDelivery(),
            setupReceipt: EXISTING_WORKTREE_SETUP,
            launchReceipt,
            mode: TERMINAL_MODE,
            timeoutMs: 10_000,
            readinessDeadline: deliveryDeadline,
            effects,
            terminalRevealWarning: undefined,
            onStage: () => undefined
          }),
        bindTerminal: () => undefined,
        onHandedOver: () => undefined,
        fail: async () => undefined
      })

      await vi.advanceTimersByTimeAsync(100)
      const brief = deliverStoredDispatchBrief({
        dispatchId: dispatch.id,
        runtime,
        ctx: scrubbedCase.ctx
      })
      expect(brief.fetchedAt).toEqual(expect.any(String))
      expect(db.getDispatchContextById(dispatch.id)?.brief_fetched_at).toBe(brief.fetchedAt)
      expect(await readyPromise).toMatchObject({ state: 'ready', turnStart: 'observed' })
    }
  })
})

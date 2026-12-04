import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { eraseRpcMethods, isStreamingMethod, type RpcContext } from '../../../core'
import { OrcaRuntimeService } from '../../../../orca-runtime'
import { OrchestrationDb } from '../../../../orchestration/db/orchestration-db'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import { buildDispatchPreamble } from '../../../../orchestration/workers/launch/worker-dispatch-preamble'
import { peerCoordinatorCaller } from '../../../../orchestration/addressing/orchestration-caller-identity'
import { ORCHESTRATION_METHODS } from '../orchestration'
import { COORDINATOR_PANE_KEY } from '../rpc-test-harness'
import { parseOrcaSessionAddress } from '../../../../../../shared/agent-session/identity/orca-session-address'

const WORKER_LAUNCH_TOKEN = 'worker_launch_token_secret'
const WORKER_LAUNCH_TOKEN_HASH = createHash('sha256').update(WORKER_LAUNCH_TOKEN).digest('hex')

type BriefResult = {
  dispatchId: string
  taskId: string
  fetchedAt: string | null
  preamble: string
}

function readBriefResult(value: unknown): BriefResult {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('dispatchId' in value) ||
    typeof value.dispatchId !== 'string' ||
    !('taskId' in value) ||
    typeof value.taskId !== 'string' ||
    !('fetchedAt' in value) ||
    (value.fetchedAt !== null && typeof value.fetchedAt !== 'string') ||
    !('preamble' in value) ||
    typeof value.preamble !== 'string'
  ) {
    throw new Error('Expected orchestration.brief receipt')
  }
  return {
    dispatchId: value.dispatchId,
    taskId: value.taskId,
    fetchedAt: value.fetchedAt,
    preamble: value.preamble
  }
}

async function callBrief(params: Record<string, unknown>, ctx: RpcContext): Promise<BriefResult> {
  const method = eraseRpcMethods(ORCHESTRATION_METHODS).find(
    (entry) => entry.name === 'orchestration.brief'
  )
  if (!method || isStreamingMethod(method)) {
    throw new Error('Expected orchestration.brief method')
  }
  const parsed = method.params ? method.params.parse(params) : params
  return readBriefResult(await method.handler(parsed, ctx))
}

describe('orchestration.brief RPC and CLI command', () => {
  const openDbs: OrchestrationDb[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    while (openDbs.length > 0) {
      openDbs.pop()?.close()
    }
  })

  function setupFixture() {
    const db = new OrchestrationDb(':memory:')
    openDbs.push(db)
    const runtime = new OrcaRuntimeService(null)
    runtime.setOrchestrationDb(db)
    const run = db.createRun({
      objective: 'Brief test run',
      coordinatorHandle: 'term_coord',
      coordinatorPaneKey: COORDINATOR_PANE_KEY
    })
    const started = db.createStartingWorkerDispatch({
      creator: { kind: 'terminal', handle: 'term_coord', paneKey: COORDINATOR_PANE_KEY },
      maxDepth: 4,
      taskSpec: 'Ship the Windows worker delivery fix with tests.',
      taskRunId: run.id,
      startOptions: { agent: 'codex' },
      runtimeEpoch: 'epoch_1'
    })
    const { task, dispatch } = started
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
    vi.spyOn(runtime, 'getTerminalOrchestrationCliTarget').mockReturnValue({
      cliCommand: 'orca',
      runsOnNativeWindows: true,
      runsInAntigravity: false
    })
    vi.spyOn(runtime, 'getTerminalPaneKey').mockImplementation((handle) => {
      if (handle === 'term_worker') {
        return 'tab_w:leaf_w'
      }
      if (handle === 'term_coord') {
        return COORDINATOR_PANE_KEY
      }
      if (handle === 'term_foreign') {
        return 'tab_f:leaf_f'
      }
      return null
    })
    vi.spyOn(runtime, 'getOrchestrationDispatchAuthority').mockImplementation((handle) =>
      handle === 'term_worker'
        ? {
            runtimeId: 'rt_test',
            ptyId: 'pty_w',
            worktreeId: 'repo_1::C:\\Users\\alice\\repo',
            terminalHandle: 'term_worker',
            paneKey: 'tab_w:leaf_w',
            processIncarnation: 'inc_1',
            launchTokenHash: WORKER_LAUNCH_TOKEN_HASH,
            hostScope: { kind: 'local', hostId: 'local' }
          }
        : null
    )
    return { db, runtime, run, task, dispatch }
  }

  it('prints the exact same text the old path pasted and stamps brief_fetched_at for the assigned worker', async () => {
    const { db, runtime, task, dispatch } = setupFixture()
    const extraSpec = 'Earlier worker left partial notes in NOTES.md.'
    const baseDrift = {
      base: 'origin/main',
      behind: 3,
      recentSubjects: ['feat: one', 'fix: two']
    }
    const gateContext =
      '\n\n--- DECISION GATE RESOLVED ---\nQuestion: Proceed?\nResolution: Yes\n\n---\n'
    db.recordDispatchBriefContext(dispatch.id, { extraSpec, baseDrift, gateContext })

    const expectedPreamble =
      buildDispatchPreamble({
        canDispatchSubWorkers: dispatch.depth < runtime.getNestedWorkerMaxDepth(),
        taskId: task.id,
        dispatchId: dispatch.id,
        taskSpec: `${task.spec}\n\n${extraSpec}`,
        coordinatorHandle: 'term_coord',
        workerHandle: 'term_worker',
        devMode: false,
        cliCommand: 'orca',
        runsOnNativeWindows: true,
        runsInAntigravity: false,
        baseDrift,
        unreadMail: false
      }) + gateContext

    expect(db.getDispatchContextById(dispatch.id)?.brief_fetched_at).toBeNull()

    const workerCtx: RpcContext = {
      runtime,
      orchestrationCompatibilityEvidence: {
        terminalHandle: 'term_worker',
        paneKey: 'tab_w:leaf_w',
        launchToken: WORKER_LAUNCH_TOKEN
      }
    }
    const result = await callBrief({ dispatch: dispatch.id, devMode: false }, workerCtx)

    expect(result.dispatchId).toBe(dispatch.id)
    expect(result.taskId).toBe(task.id)
    expect(result.preamble).toBe(expectedPreamble)
    expect(result.fetchedAt).toEqual(expect.any(String))
    expect(db.getDispatchContextById(dispatch.id)?.brief_fetched_at).toBe(result.fetchedAt)

    // Calling brief again is idempotent and preserves the first brief_fetched_at timestamp.
    const second = await callBrief({ dispatch: dispatch.id, devMode: false }, workerCtx)
    expect(second.fetchedAt).toBe(result.fetchedAt)
    expect(second.preamble).toBe(expectedPreamble)
  })

  it('allows the owning coordinator to read without stamping brief_fetched_at', async () => {
    const { db, runtime, dispatch } = setupFixture()
    const coordCtx: RpcContext = {
      runtime,
      orchestrationCompatibilityEvidence: {
        terminalHandle: 'term_coord',
        paneKey: COORDINATOR_PANE_KEY
      }
    }
    const result = await callBrief({ dispatch: dispatch.id }, coordCtx)
    expect(result.fetchedAt).toBeNull()
    expect(result.preamble).toContain(dispatch.id)
    expect(db.getDispatchContextById(dispatch.id)?.brief_fetched_at).toBeNull()
  })

  it('gives a clear error for an unknown dispatch id', async () => {
    const { runtime } = setupFixture()
    await expect(callBrief({ dispatch: 'ctx_does_not_exist' }, { runtime })).rejects.toThrow(
      'Dispatch ctx_does_not_exist was not found.'
    )
  })

  it('gives a clear error for a foreign worker, foreign session, foreign coordinator, or foreign peer', async () => {
    const { db, runtime, dispatch } = setupFixture()

    // Foreign worker terminal
    await expect(
      callBrief(
        { dispatch: dispatch.id },
        {
          runtime,
          orchestrationCompatibilityEvidence: {
            terminalHandle: 'term_foreign',
            paneKey: 'tab_f:leaf_f'
          }
        }
      )
    ).rejects.toThrow(`Dispatch ${dispatch.id} does not belong to this worker or Run.`)

    // Foreign chat session
    const foreignSessionId = parseOrcaSessionAddress(
      'orca_session_id:11111111-1111-4111-8111-111111111111'
    )
    if (!foreignSessionId) {
      throw new Error('Expected valid Orca session address')
    }
    await expect(
      callBrief(
        { dispatch: dispatch.id },
        {
          runtime,
          orchestrationCaller: {
            address: `orca_session_id:${foreignSessionId}`,
            terminalHandle: null,
            paneKey: null,
            orcaSessionId: foreignSessionId,
            sessionId: foreignSessionId,
            workspaceId: 'repo_1::wt'
          }
        }
      )
    ).rejects.toThrow(`Dispatch ${dispatch.id} does not belong to this caller or Run.`)

    // Foreign paired peer coordinating a different Run
    const peerRun = db.admitPeerRun({
      peerFingerprint: 'fp_other',
      peerRun: {
        conversationId: 'conv_other',
        runId: 'run_home_other',
        label: 'RemoteMac'
      }
    })
    await expect(
      callBrief(
        { dispatch: dispatch.id },
        {
          runtime,
          orchestrationCaller: peerCoordinatorCaller(peerRun)
        }
      )
    ).rejects.toThrow(`Dispatch ${dispatch.id} is not in the Run RemoteMac coordinates here.`)
  })

  it('verifies a token-carrying non-hook terminal worker via currentRuntimeLaunchSufficient, and does not stamp unverified callers', async () => {
    const { db, runtime, dispatch } = setupFixture()
    // Non-hook agents (e.g. Pi, OpenCode) have no hook attestation, so verifyOrchestrationCompatibilityCaller
    // relies on currentRuntimeLaunchSufficient with the live PTY + launch token hash.
    const verifySpy = vi.spyOn(runtime, 'verifyOrchestrationCompatibilityCaller')

    // Unverified caller (wrong launch token) gets read-only brief text without stamping brief_fetched_at.
    const unverified = await callBrief(
      { dispatch: dispatch.id },
      {
        runtime,
        orchestrationCompatibilityEvidence: {
          terminalHandle: 'term_worker',
          paneKey: 'tab_w:leaf_w',
          launchToken: 'invalid_token'
        }
      }
    )
    expect(verifySpy).toHaveBeenCalledWith(
      expect.objectContaining({ terminalHandle: 'term_worker', launchToken: 'invalid_token' }),
      { currentRuntimeLaunchSufficient: true }
    )
    expect(unverified.preamble).toContain(dispatch.id)
    expect(unverified.fetchedAt).toBeNull()
    expect(db.getDispatchContextById(dispatch.id)?.brief_fetched_at).toBeNull()

    // Verified non-hook worker carrying the real launch token stamps brief_fetched_at.
    const verified = await callBrief(
      { dispatch: dispatch.id },
      {
        runtime,
        orchestrationCompatibilityEvidence: {
          terminalHandle: 'term_worker',
          paneKey: 'tab_w:leaf_w',
          launchToken: WORKER_LAUNCH_TOKEN
        }
      }
    )
    expect(verified.dispatchId).toBe(dispatch.id)
    expect(verified.fetchedAt).toEqual(expect.any(String))
    expect(db.getDispatchContextById(dispatch.id)?.brief_fetched_at).toBe(verified.fetchedAt)
  })

  it('enforces stamp semantics across unattributed plain shell, session assignee, session coordinator, and same-Run peer callers', async () => {
    const { db, runtime, dispatch } = setupFixture()

    // Unattributed plain-shell caller (no ORCA_* env) reads the brief without stamping brief_fetched_at.
    const unattributed = await callBrief({ dispatch: dispatch.id }, { runtime })
    expect(unattributed.preamble).toContain(dispatch.id)
    expect(unattributed.fetchedAt).toBeNull()
    expect(db.getDispatchContextById(dispatch.id)?.brief_fetched_at).toBeNull()

    // Session callers (assignee stamps, coordinator does not) and same-Run peer (does not stamp).
    const coordSessionId = parseOrcaSessionAddress(
      'orca_session_id:22222222-2222-4222-8222-222222222222'
    )
    const workerSessionId = parseOrcaSessionAddress(
      'orca_session_id:33333333-3333-4333-8333-333333333333'
    )
    if (!coordSessionId || !workerSessionId) {
      throw new Error('Expected valid Orca session addresses')
    }
    const sessionRun = db.createRun({
      objective: 'Session brief access run',
      coordinatorHandle: `orca_session_id:${coordSessionId}`,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: coordSessionId
    })
    const sessionTask = db.createTask({ runId: sessionRun.id, spec: 'Session access spec' })
    const sessionDispatch = db.createDispatchContext({
      taskId: sessionTask.id,
      assigneeHandle: `orca_session_id:${workerSessionId}`,
      creator: {
        kind: 'session',
        orcaSessionId: coordSessionId
      },
      maxDepth: 4
    })

    // Creator / Run coordinator session reads without stamping.
    const coordRead = await callBrief(
      { dispatch: sessionDispatch.id },
      {
        runtime,
        orchestrationCaller: {
          address: `orca_session_id:${coordSessionId}`,
          terminalHandle: null,
          paneKey: null,
          orcaSessionId: coordSessionId,
          sessionId: coordSessionId,
          workspaceId: 'repo_1::wt'
        }
      }
    )
    expect(coordRead.fetchedAt).toBeNull()

    // Same-Run peer coordinator reads without stamping.
    const samePeerRun = db.admitPeerRun({
      peerFingerprint: 'fp_same',
      peerRun: {
        conversationId: 'conv_same',
        runId: 'run_home_same',
        label: 'SameHome'
      }
    })
    const peerTask = db.createTask({ runId: samePeerRun.run_id, spec: 'Peer access spec' })
    const peerDispatch = db.createDispatchContext({
      taskId: peerTask.id,
      assigneeHandle: 'term_peer_worker',
      assigneePaneKey: 'tab_p:leaf_p',
      creator: { kind: 'system' },
      maxDepth: 4
    })
    const peerRead = await callBrief(
      { dispatch: peerDispatch.id },
      { runtime, orchestrationCaller: peerCoordinatorCaller(samePeerRun) }
    )
    expect(peerRead.fetchedAt).toBeNull()

    // Assignee session caller stamps brief_fetched_at.
    const assigneeRead = await callBrief(
      { dispatch: sessionDispatch.id },
      {
        runtime,
        orchestrationCaller: {
          address: `orca_session_id:${workerSessionId}`,
          terminalHandle: null,
          paneKey: null,
          orcaSessionId: workerSessionId,
          sessionId: workerSessionId,
          workspaceId: 'repo_1::wt'
        }
      }
    )
    expect(assigneeRead.fetchedAt).toEqual(expect.any(String))
  })

  it('preserves Antigravity sandbox guidance on existing Windows terminals when cached PTY agent fields are empty', async () => {
    const { db, runtime, run } = setupFixture()
    const existingTask = db.createTask({
      runId: run.id,
      spec: 'Existing Antigravity terminal task'
    })
    const existingDispatch = db.createDispatchContext({
      taskId: existingTask.id,
      assigneeHandle: 'term_existing_agy',
      assigneePaneKey: 'tab_a:leaf_a',
      creator: { kind: 'terminal', handle: 'term_coord', paneKey: COORDINATOR_PANE_KEY },
      maxDepth: 4
    })
    db.recordDispatchBriefContext(existingDispatch.id, { runsInAntigravity: true })
    vi.spyOn(runtime, 'getTerminalOrchestrationCliTarget').mockReturnValue({
      cliCommand: 'orca',
      runsOnNativeWindows: true
    })

    const result = await callBrief(
      { dispatch: existingDispatch.id },
      {
        runtime,
        orchestrationCompatibilityEvidence: {
          terminalHandle: 'term_existing_agy',
          paneKey: 'tab_a:leaf_a'
        }
      }
    )
    expect(result.preamble).toContain('BypassSandbox: true')
  })

  it('refuses assignee brief fetches for failed, revoked, stopping, or completed dispatches while allowing coordinator inspection', async () => {
    const verifiedWorkerCtx = (runtime: OrcaRuntimeService): RpcContext => ({
      runtime,
      orchestrationCompatibilityEvidence: {
        terminalHandle: 'term_worker',
        paneKey: 'tab_w:leaf_w',
        launchToken: WORKER_LAUNCH_TOKEN
      }
    })
    const coordCtx = (runtime: OrcaRuntimeService): RpcContext => ({
      runtime,
      orchestrationCompatibilityEvidence: {
        terminalHandle: 'term_coord',
        paneKey: COORDINATOR_PANE_KEY
      }
    })

    // 1. Failed dispatch (e.g. 10-minute never-ready expiry): status='failed' + capability_revoked_at set.
    const failedFixture = setupFixture()
    failedFixture.db.failWorkerStart(
      failedFixture.dispatch.id,
      'agent_readiness',
      "Its agent wasn't ready within 10 min, so Orca never typed its brief."
    )
    await expect(
      callBrief({ dispatch: failedFixture.dispatch.id }, verifiedWorkerCtx(failedFixture.runtime))
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof OrchestrationError &&
        err.code === 'dispatch_inactive' &&
        /stopped|not start/i.test(err.message)
    )
    expect(
      failedFixture.db.getDispatchContextById(failedFixture.dispatch.id)?.brief_fetched_at
    ).toBeNull()
    // Coordinator and plain-shell inspection still work read-only.
    const coordView = await callBrief(
      { dispatch: failedFixture.dispatch.id },
      coordCtx(failedFixture.runtime)
    )
    expect(coordView.preamble).toContain(failedFixture.dispatch.id)
    expect(coordView.fetchedAt).toBeNull()
    const shellView = await callBrief(
      { dispatch: failedFixture.dispatch.id },
      { runtime: failedFixture.runtime }
    )
    expect(shellView.fetchedAt).toBeNull()

    // 2. Revoked capability on an otherwise still-pending dispatch.
    const revokedFixture = setupFixture()
    revokedFixture.db.db
      .prepare('UPDATE dispatch_contexts SET capability_revoked_at = ? WHERE id = ?')
      .run('2026-01-01T00:00:00.000Z', revokedFixture.dispatch.id)
    await expect(
      callBrief({ dispatch: revokedFixture.dispatch.id }, verifiedWorkerCtx(revokedFixture.runtime))
    ).rejects.toMatchObject({ code: 'dispatch_inactive' })

    // 3. Stopping worker dispatch.
    const stoppingFixture = setupFixture()
    stoppingFixture.db.db
      .prepare("UPDATE worker_dispatches SET state = 'stopping' WHERE dispatch_id = ?")
      .run(stoppingFixture.dispatch.id)
    await expect(
      callBrief(
        { dispatch: stoppingFixture.dispatch.id },
        verifiedWorkerCtx(stoppingFixture.runtime)
      )
    ).rejects.toMatchObject({ code: 'dispatch_inactive' })

    // 4. Completed dispatch.
    const completedFixture = setupFixture()
    completedFixture.db.db
      .prepare("UPDATE dispatch_contexts SET status = 'completed' WHERE id = ?")
      .run(completedFixture.dispatch.id)
    await expect(
      callBrief(
        { dispatch: completedFixture.dispatch.id },
        verifiedWorkerCtx(completedFixture.runtime)
      )
    ).rejects.toMatchObject({ code: 'dispatch_inactive' })
  })
})

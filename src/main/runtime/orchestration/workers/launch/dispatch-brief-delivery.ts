import type { AgentLaunchProfileSettings } from '../../../../../shared/agent-launch/choices/tui-agent-launch-defaults'
import { formatOrcaSessionAddress } from '../../../../../shared/agent-session/identity/orca-session-address'
import { buildWindowsDispatchBriefPointer } from '../../../../../shared/orchestration/workers/dispatch-brief-pointer'
import type { OrcaRuntimeService } from '../../../orca-runtime'
import type { RpcContext } from '../../../rpc/core'
import { orcaSessionIdOrHandle } from '../../addressing/orchestration-party'
import { parseDispatchBriefContext } from '../../db/dispatch-context/dispatch-brief'
import type { OrchestrationDb } from '../../db/orchestration-db'
import type { DispatchContextRow, TaskRow } from '../../db/orchestration-records'
import { isEquivalentPaneKey } from '../../db/pane-key-match'
import { OrchestrationError } from '../../orchestration-error'
import {
  resolveDispatchCliTarget,
  type OrchestrationCliCommand,
  type OrchestrationCliTarget
} from './orchestration-cli-command'
import { confirmUnknownWorkerStart } from '../turn-stops/worker-working-observation'
import {
  buildWindowsDispatchBriefPointerWithHint,
  resolveWindowsBriefPointerSandboxHint
} from './windows-brief-pointer-sandbox-hint'
import { buildDispatchPreamble } from './worker-dispatch-preamble'

export { buildWindowsDispatchBriefPointer }

/** Native Windows terminal workers always receive the one-line brief pointer; macOS/Linux/WSL/SSH stay unchanged. */
export function shouldUseWindowsDispatchBriefPointer(args: {
  runsOnNativeWindows: boolean | undefined
}): boolean {
  return args.runsOnNativeWindows === true
}

export function resolveBriefPointerCliCommand(
  cliTarget: Pick<OrchestrationCliTarget, 'cliCommand'>,
  devMode: boolean | undefined
): OrchestrationCliCommand {
  return devMode ? 'orca-dev' : cliTarget.cliCommand
}

export function readRuntimeLaunchProfileSettings(
  runtime: { requireStore?: OrcaRuntimeService['requireStore'] } | undefined
): AgentLaunchProfileSettings | undefined {
  if (!runtime?.requireStore) {
    return undefined
  }
  try {
    return runtime.requireStore().getSettings()
  } catch {
    return undefined
  }
}

export function buildWindowsDispatchBriefPointerForTarget(args: {
  dispatchId: string
  cliTarget: OrchestrationCliTarget | undefined
  devMode: boolean | undefined
  settings?: AgentLaunchProfileSettings | null
}): string {
  const cli = resolveBriefPointerCliCommand(args.cliTarget ?? { cliCommand: 'orca' }, args.devMode)
  const sandboxHint =
    args.settings !== undefined
      ? resolveWindowsBriefPointerSandboxHint({
          agent: args.cliTarget?.agent,
          runsInAntigravity: args.cliTarget?.runsInAntigravity,
          settings: args.settings
        })
      : (args.cliTarget?.sandboxHint ??
        resolveWindowsBriefPointerSandboxHint({
          agent: args.cliTarget?.agent,
          runsInAntigravity: args.cliTarget?.runsInAntigravity
        }))
  return buildWindowsDispatchBriefPointerWithHint(args.dispatchId, cli, sandboxHint)
}

function readWorkerStartAgent(db: OrchestrationDb, dispatchId: string): string | null {
  const raw = db.getWorkerDispatch(dispatchId)?.start_options
  if (!raw) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'agent' in parsed &&
      typeof parsed.agent === 'string' &&
      parsed.agent.trim()
    ) {
      return parsed.agent.trim()
    }
  } catch {
    return null
  }
  return null
}

/** Build the exact preamble + task text for `orchestration.brief` from persisted orchestration state. */
export function buildStoredDispatchBriefPreamble(args: {
  runtime: Pick<OrcaRuntimeService, 'getNestedWorkerMaxDepth' | 'getTerminalOrchestrationCliTarget'>
  db: OrchestrationDb
  dispatch: DispatchContextRow
  task: TaskRow
  devMode?: boolean
  fallbackAgent?: string | null
}): string {
  const { runtime, db, dispatch, task } = args
  const briefContext = parseDispatchBriefContext(dispatch.brief_context)
  const taskSpec =
    briefContext?.taskSpecOverride ??
    (briefContext?.extraSpec ? `${task.spec}\n\n${briefContext.extraSpec}` : task.spec)
  const workerHandle = dispatch.assignee_orca_session_id
    ? formatOrcaSessionAddress(dispatch.assignee_orca_session_id)
    : orcaSessionIdOrHandle(dispatch.assignee_handle ?? 'worker', db)
  const coordinatorHandle = dispatch.creator_orca_session_id
    ? formatOrcaSessionAddress(dispatch.creator_orca_session_id)
    : orcaSessionIdOrHandle(
        briefContext?.coordinatorHandle ?? dispatch.creator_handle ?? 'coordinator',
        db
      )
  const fallbackAgent = args.fallbackAgent ?? readWorkerStartAgent(db, dispatch.id)
  const resolvedCliTarget = resolveDispatchCliTarget(
    runtime.getTerminalOrchestrationCliTarget(workerHandle),
    null,
    fallbackAgent
  )
  const cliTarget =
    resolvedCliTarget.runsInAntigravity === undefined &&
    briefContext?.runsInAntigravity !== undefined
      ? { ...resolvedCliTarget, runsInAntigravity: briefContext.runsInAntigravity }
      : resolvedCliTarget
  const preamble = buildDispatchPreamble({
    canDispatchSubWorkers: dispatch.depth < runtime.getNestedWorkerMaxDepth(),
    taskId: task.id,
    dispatchId: dispatch.id,
    taskSpec,
    coordinatorHandle,
    coordinatedFrom: db.getPeerRun(dispatch.run_id)?.home_label,
    workerHandle,
    devMode: args.devMode,
    ...cliTarget,
    ...(briefContext?.baseDrift ? { baseDrift: briefContext.baseDrift } : {}),
    unreadMail: db.getLatestUnreadMessageSequence(`dispatch:${dispatch.id}`) !== undefined
  })
  return briefContext?.gateContext ? `${preamble}${briefContext.gateContext}` : preamble
}

/** Authorize `orchestration.brief`: allow the assigned worker, its creator/Run coordinator, or unattributed local shells; reject foreign workers/Runs. */
export function authorizeDispatchBriefAccess(args: {
  dispatch: DispatchContextRow
  db: OrchestrationDb
  runtime: Pick<OrcaRuntimeService, 'getTerminalPaneKey' | 'verifyOrchestrationCompatibilityCaller'>
  ctx: Pick<
    RpcContext,
    | 'orchestrationCaller'
    | 'orchestrationCompatibilityEvidence'
    | 'orchestrationCompatibilityCallerAuthority'
  >
}): { stampFetched: boolean; isAssignee: boolean } {
  const { dispatch, db, runtime, ctx } = args
  const caller = ctx.orchestrationCaller
  if (caller?.kind === 'peer') {
    if (dispatch.run_id !== caller.peerRun.run_id) {
      throw new OrchestrationError(
        'forbidden',
        `Dispatch ${dispatch.id} is not in the Run ${caller.peerRun.home_label} coordinates here.`
      )
    }
    return { stampFetched: false, isAssignee: false }
  }
  if (caller) {
    const sessionId = caller.orcaSessionId
    if (
      dispatch.assignee_orca_session_id === sessionId ||
      dispatch.assignee_handle === caller.address
    ) {
      return { stampFetched: true, isAssignee: true }
    }
    const run = db.getRun(dispatch.run_id)
    if (
      dispatch.creator_orca_session_id === sessionId ||
      run?.coordinator_orca_session_id === sessionId
    ) {
      return { stampFetched: false, isAssignee: false }
    }
    throw new OrchestrationError(
      'forbidden',
      `Dispatch ${dispatch.id} does not belong to this caller or Run.`
    )
  }

  const evidence = ctx.orchestrationCompatibilityEvidence
  const authority = ctx.orchestrationCompatibilityCallerAuthority
  const attested = evidence ? runtime.verifyOrchestrationCompatibilityCaller(evidence) : null
  const callerHandle =
    attested?.terminalHandle ?? authority?.terminalHandle ?? evidence?.terminalHandle ?? null
  const callerPaneKey =
    attested?.paneKey ??
    authority?.paneKey ??
    (callerHandle ? runtime.getTerminalPaneKey(callerHandle) : null) ??
    evidence?.paneKey ??
    null

  if (callerHandle !== null || callerPaneKey !== null) {
    const matches = (targetHandle: string | null, targetPaneKey: string | null): boolean =>
      (callerHandle !== null && targetHandle === callerHandle) ||
      (callerPaneKey !== null &&
        targetPaneKey !== null &&
        isEquivalentPaneKey(callerPaneKey, targetPaneKey))

    if (matches(dispatch.assignee_handle, dispatch.assignee_pane_key)) {
      return { stampFetched: true, isAssignee: true }
    }
    const run = db.getRun(dispatch.run_id)
    if (
      matches(dispatch.creator_handle, dispatch.creator_pane_key) ||
      (run !== undefined && matches(run.coordinator_handle, run.coordinator_pane_key))
    ) {
      return { stampFetched: false, isAssignee: false }
    }
    throw new OrchestrationError(
      'forbidden',
      `Dispatch ${dispatch.id} does not belong to this worker or Run.`
    )
  }

  // Shells that stripped ORCA_* env vars (e.g. cmd.exe with core env inherit) have no caller identity.
  return { stampFetched: true, isAssignee: false }
}

/** Deliver `orchestration.brief`: authorize caller, refuse inactive attempts for assignees, and stamp active worker fetches. */
export function deliverStoredDispatchBrief(args: {
  dispatchId: string
  devMode?: boolean
  runtime: OrcaRuntimeService
  ctx: Pick<
    RpcContext,
    | 'orchestrationCaller'
    | 'orchestrationCompatibilityEvidence'
    | 'orchestrationCompatibilityCallerAuthority'
  >
}): { dispatchId: string; taskId: string; fetchedAt: string | null; preamble: string } {
  const { runtime, ctx } = args
  const db = runtime.getOrchestrationDb()
  const dispatch = db.getDispatchContextById(args.dispatchId)
  if (!dispatch) {
    throw new OrchestrationError('dispatch_not_found', `Dispatch ${args.dispatchId} was not found.`)
  }
  const task = db.getTask(dispatch.task_id)
  if (!task) {
    throw new OrchestrationError('task_not_found', `Task ${dispatch.task_id} was not found.`)
  }
  const { stampFetched, isAssignee } = authorizeDispatchBriefAccess({ dispatch, db, runtime, ctx })
  const inactive =
    (dispatch.status !== 'pending' && dispatch.status !== 'dispatched') ||
    dispatch.capability_revoked_at !== null ||
    db.getWorkerDispatch(dispatch.id)?.state === 'stopping'
  if (isAssignee && inactive) {
    throw new OrchestrationError(
      'dispatch_inactive',
      `Dispatch ${dispatch.id} is no longer active (${dispatch.status}); this worker attempt was stopped, do not start this task.`
    )
  }
  const preamble = buildStoredDispatchBriefPreamble({
    runtime,
    db,
    dispatch,
    task,
    devMode: args.devMode
  })
  const shouldStamp = stampFetched && !inactive
  const fetchedAt = shouldStamp
    ? db.recordDispatchBriefFetched(dispatch.id)
    : dispatch.brief_fetched_at
  if (shouldStamp) {
    confirmUnknownWorkerStart(db, dispatch.id)
  }
  return { dispatchId: dispatch.id, taskId: task.id, fetchedAt, preamble }
}

import {
  resolvedTuiAgentArgsBypassPermissions,
  type AgentLaunchProfileSettings
} from '../../../../../shared/agent-launch/choices/tui-agent-launch-defaults'
import {
  ANTIGRAVITY_ORCHESTRATION_BYPASS_COMMANDS,
  antigravityOrchestrationSandboxBypassRule,
  windowsSandboxCliEscalationRule
} from '../../../../../shared/cli/windows-sandbox-cli-escalation'
import { buildWindowsDispatchBriefPointer } from '../../../../../shared/orchestration/workers/dispatch-brief-pointer'

export type WindowsDispatchBriefSandboxHint = 'windows-codex' | 'antigravity'

const ANTIGRAVITY_BRIEF_BYPASS_COMMANDS = [
  'brief',
  ...ANTIGRAVITY_ORCHESTRATION_BYPASS_COMMANDS
] as const

/** Emit a sandbox hint only for agents that need one on Windows and are not running on Full access. */
export function resolveWindowsBriefPointerSandboxHint(args: {
  agent?: string | null
  runsInAntigravity?: boolean
  settings?: AgentLaunchProfileSettings | null
}): WindowsDispatchBriefSandboxHint | undefined {
  const effectiveAgent = args.runsInAntigravity ? 'antigravity' : args.agent
  if (effectiveAgent !== 'codex' && effectiveAgent !== 'antigravity') {
    return undefined
  }
  if (resolvedTuiAgentArgsBypassPermissions(effectiveAgent, args.settings, 'win32')) {
    return undefined
  }
  return effectiveAgent === 'antigravity' ? 'antigravity' : 'windows-codex'
}

/** Build the single-line Windows brief pointer, optionally appending the reused sandbox sentence. */
export function buildWindowsDispatchBriefPointerWithHint(
  dispatchId: string,
  cli: 'orca' | 'orca-dev' | 'orca-ide' = 'orca',
  sandboxHint?: WindowsDispatchBriefSandboxHint
): string {
  const base = buildWindowsDispatchBriefPointer(dispatchId, cli)
  if (sandboxHint === 'windows-codex') {
    return `${base} ${windowsSandboxCliEscalationRule(cli, 'worker_done')}`
  }
  if (sandboxHint === 'antigravity') {
    return `${base} ${antigravityOrchestrationSandboxBypassRule(cli, ANTIGRAVITY_BRIEF_BYPASS_COMMANDS)}`
  }
  return base
}

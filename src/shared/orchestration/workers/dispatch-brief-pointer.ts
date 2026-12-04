import {
  resolvedTuiAgentArgsBypassPermissions,
  type AgentLaunchProfileSettings
} from '../../agent-launch/choices/tui-agent-launch-defaults'
import {
  ANTIGRAVITY_ORCHESTRATION_BYPASS_COMMANDS,
  antigravityOrchestrationSandboxBypassRule,
  windowsSandboxCliEscalationRule
} from '../../cli/windows-sandbox-cli-escalation'

export type WindowsDispatchBriefSandboxHint = 'windows-codex' | 'antigravity'

// Bounded scan covers the single-line pointer plus an optional sandbox hint and pasted_content wrappers.
const BRIEF_POINTER_SCAN_LIMIT = 1024
const BRIEF_POINTER_TRAILING_HINT =
  "(?:\\s+(?:On Windows, if a sandboxed shell reports `?(?:orca(?:-dev|-ide)?)`? as not recognized or access denied before Orca itself runs, the sandbox cannot read Orca's install: re-run that command, and later `?(?:orca(?:-dev|-ide)?)`? commands including worker_done, with escalated permissions\\.|Run only these `?(?:orca(?:-dev|-ide)?)\\s+orchestration`? commands \\([^)\\r\\n]{1,120}\\) with the terminal sandbox bypassed \\(`?BypassSandbox: true`?\\); Antigravity's sandbox blocks Orca runtime access\\.))?"
const BRIEF_POINTER_RE = new RegExp(
  `^\\s*(?:<pasted_content[^>]{0,64}>\\s*)*You are a worker started by Orca, the multi-agent IDE you are running in\\. Get your task from Orca by running \`?(?:orca(?:-dev|-ide)?)\\s+orchestration\\s+brief\\s+--dispatch\\s+(ctx_[A-Za-z0-9_-]+)\`?(?:,\\s+then follow it\\.?)?${BRIEF_POINTER_TRAILING_HINT}(?:\\s*<\\/pasted_content>)*\\s*$`
)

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

/** Single-line Windows terminal worker pointer; backticks stay intact under PowerShell single quotes and cmd double quotes. */
export function buildWindowsDispatchBriefPointer(
  dispatchId: string,
  cli: 'orca' | 'orca-dev' | 'orca-ide' = 'orca',
  options?: { sandboxHint?: WindowsDispatchBriefSandboxHint }
): string {
  const base = `You are a worker started by Orca, the multi-agent IDE you are running in. Get your task from Orca by running \`${cli} orchestration brief --dispatch ${dispatchId}\`, then follow it.`
  if (options?.sandboxHint === 'windows-codex') {
    return `${base} ${windowsSandboxCliEscalationRule(cli, 'worker_done')}`
  }
  if (options?.sandboxHint === 'antigravity') {
    return `${base} ${antigravityOrchestrationSandboxBypassRule(cli, ANTIGRAVITY_BRIEF_BYPASS_COMMANDS)}`
  }
  return base
}

/** Extract the Dispatch ID from a brief-pointer prompt, or null for other prompts. */
export function getOrcaDispatchBriefPointerDispatchId(prompt: string): string | null {
  const match = BRIEF_POINTER_RE.exec(prompt.slice(0, BRIEF_POINTER_SCAN_LIMIT))
  return match?.[1] ?? null
}

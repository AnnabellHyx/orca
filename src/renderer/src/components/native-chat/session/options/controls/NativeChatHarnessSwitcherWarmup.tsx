import { useCallback, useEffect, useRef, useState } from 'react'
import { isTuiAgent } from '../../../../../../../shared/agent-launch/catalog/tui-agent-config'
import type { NativeChatHarnessSwitchControl } from '../structured/use-native-chat-harness-switch'
import { catalogUnread } from './native-chat-harness-switcher-opening'
import { useHarnessSwitcherEntries } from './use-harness-switcher-entries'

type WarmedSwitch = Pick<
  NativeChatHarnessSwitchControl,
  'worktreeId' | 'target' | 'activeAgent' | 'selectedAgent' | 'entries'
>

let claimed = false
/** One warm-up per app session: the first composer to mount reads for every later picker. */
function claimHarnessSwitcherWarmup(): boolean {
  if (claimed) {
    return false
  }
  claimed = true
  return true
}
export function resetHarnessSwitcherWarmupForTests(): void {
  claimed = false
}

/** Past this the reads are left to the picker itself, so a stuck host never keeps them mounted. */
const WARMUP_GIVE_UP_MS = 30_000
const WARMUP_IDLE_FALLBACK_MS = 2000

/**
 * Reads the agents and the current agent's models once the app is idle, before any picker opens,
 * so the first open renders its final list at once. Renders nothing.
 */
export function NativeChatHarnessSwitcherWarmup({
  harnessSwitch
}: {
  harnessSwitch: WarmedSwitch
}): React.JSX.Element | null {
  // Supplied entries (fixtures) have nothing to read.
  const [owner] = useState(() => !harnessSwitch.entries && claimHarnessSwitcherWarmup())
  const [phase, setPhase] = useState<'waiting' | 'reading' | 'done'>('waiting')
  const done = useRef(false)
  const finish = useCallback(() => {
    done.current = true
    setPhase('done')
  }, [])
  useEffect(() => {
    if (!owner) {
      return
    }
    const start = () => setPhase((current) => (current === 'waiting' ? 'reading' : current))
    const giveUp = setTimeout(finish, WARMUP_GIVE_UP_MS)
    // Idle when the app gets there, or after the fallback either way; a second start is a no-op.
    const fallback = setTimeout(start, WARMUP_IDLE_FALLBACK_MS)
    const idle =
      typeof requestIdleCallback === 'function'
        ? requestIdleCallback(start, { timeout: WARMUP_IDLE_FALLBACK_MS })
        : undefined
    return () => {
      clearTimeout(giveUp)
      clearTimeout(fallback)
      if (idle !== undefined) {
        cancelIdleCallback(idle)
      }
      // A composer that leaves before the reads finish hands the warm-up to the next one.
      if (!done.current) {
        claimed = false
      }
    }
  }, [owner, finish])
  return owner && phase === 'reading' ? (
    <HarnessSwitcherWarmupReads harnessSwitch={harnessSwitch} onDone={finish} />
  ) : null
}

function HarnessSwitcherWarmupReads({
  harnessSwitch,
  onDone
}: {
  harnessSwitch: WarmedSwitch
  onDone: () => void
}): null {
  const selected = isTuiAgent(harnessSwitch.selectedAgent) ? harnessSwitch.selectedAgent : null
  const { entries, settled } = useHarnessSwitcherEntries(harnessSwitch, selected, false)
  const shown = entries.find((entry) => entry.agent === selected) ?? null
  const ready = settled && entries.length > 0 && !catalogUnread(shown)
  useEffect(() => {
    if (ready) {
      onDone()
    }
  }, [ready, onDone])
  return null
}

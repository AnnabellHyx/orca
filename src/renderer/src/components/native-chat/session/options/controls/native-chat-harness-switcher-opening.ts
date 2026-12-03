import { useEffect, useState } from 'react'
import type { AgentPickerEntry } from '../../../../../../../shared/agent-launch/picker/agent-launch-picker'

/** The agents each picker last showed, so reopening shows them at once while fresh ones load. */
const lastShownEntries = new Map<string, AgentPickerEntry[]>()
const MAX_LAST_SHOWN_ENTRY_SETS = 16
export function rememberLastShownEntries(key: string, entries: AgentPickerEntry[]): void {
  lastShownEntries.delete(key)
  lastShownEntries.set(key, entries)
  if (lastShownEntries.size > MAX_LAST_SHOWN_ENTRY_SETS) {
    const oldest = lastShownEntries.keys().next().value
    if (oldest !== undefined) {
      lastShownEntries.delete(oldest)
    }
  }
}

export function withLastShownEntries(
  live: AgentPickerEntry[],
  last: AgentPickerEntry[] | undefined
): AgentPickerEntry[] {
  if (!live.length) {
    return last ?? live
  }
  return live.map((entry) => {
    const unread = entry.catalogRead === undefined || entry.catalogRead === 'pending'
    const shown = unread && last?.find((e) => e.agent === entry.agent)
    return shown && shown.catalogRead === 'settled'
      ? { ...entry, catalog: shown.catalog, catalogRead: shown.catalogRead }
      : entry
  })
}

export function lastShownEntriesFor(key: string): AgentPickerEntry[] | undefined {
  return lastShownEntries.get(key)
}

/** The shown agent's models are not read yet, so its list would show only stand-in rows. */
export function catalogUnread(entry: AgentPickerEntry | null): boolean {
  return entry !== null && (entry.catalogRead === undefined || entry.catalogRead === 'pending')
}

/** Short enough to stay inside the open fade; a picker ready by then opens without a loading frame. */
const OPENING_HIDDEN_MS = 150
/** A catalog this slow shows its own status rather than holding the picker on the loading frame. */
const OPENING_LOADING_CAP_MS = 3000
export type HarnessSwitcherOpening = 'hidden' | 'loading' | 'ready'

/**
 * How the picker opens while its agents or the shown agent's models load: hidden through the fade,
 * then a fixed-size loading frame, never a stand-in list. Once ready it stays ready for this open.
 */
export function useHarnessSwitcherOpening(loading: boolean): HarnessSwitcherOpening {
  const [elapsed, setElapsed] = useState<'start' | 'shown' | 'capped'>('start')
  const [wasReady, setWasReady] = useState(!loading)
  if (!loading && !wasReady) {
    setWasReady(true)
  }
  useEffect(() => {
    const shown = setTimeout(() => setElapsed('shown'), OPENING_HIDDEN_MS)
    const capped = setTimeout(() => setElapsed('capped'), OPENING_LOADING_CAP_MS)
    return () => {
      clearTimeout(shown)
      clearTimeout(capped)
    }
  }, [])
  if (wasReady || !loading || elapsed === 'capped') {
    return 'ready'
  }
  return elapsed === 'start' ? 'hidden' : 'loading'
}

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

/** Agents or the shown agent's models still loading: hidden briefly so the picker never opens on a
 *  stand-in list, then shown as it is so a slow catalog shows its own loading state. */
const OPENING_HOLD_MS = 300
export function useHiddenWhileOpening(loading: boolean): boolean {
  const [held, setHeld] = useState(true)
  useEffect(() => {
    const timer = setTimeout(() => setHeld(false), OPENING_HOLD_MS)
    return () => clearTimeout(timer)
  }, [])
  return held && loading
}

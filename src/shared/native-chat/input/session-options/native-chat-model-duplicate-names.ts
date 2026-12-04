import type { SessionOptionSelectChoice } from '../native-chat-session-options'

/**
 * Details for rows which share a visible name (one model from two providers): the description, or
 * the full id where the name and description both repeat.
 */
export function duplicateNameDetails<T>(
  rows: readonly T[],
  name: (row: T) => string,
  description: (row: T) => string | undefined,
  id: (row: T) => string
): ReadonlyMap<T, string> {
  const count = (keys: string[]) => {
    const counts = new Map<string, number>()
    for (const key of keys) {
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }
  const names = count(rows.map(name))
  const shared = rows.filter((row) => (names.get(name(row)) ?? 0) > 1)
  const detail = (row: T) => description(row)?.trim() || id(row)
  const pairs = count(shared.map((row) => `${name(row)}\u0000${detail(row)}`))
  return new Map(
    shared.map((row) => [
      row,
      (pairs.get(`${name(row)}\u0000${detail(row)}`) ?? 0) > 1 ? id(row) : detail(row)
    ])
  )
}

export function nativeChatModelDuplicateNameDetails(
  rows: readonly SessionOptionSelectChoice[],
  name: (choice: SessionOptionSelectChoice) => string
): ReadonlyMap<string, string> {
  const details = duplicateNameDetails(
    rows,
    name,
    (row) => row.description,
    (row) => row.value
  )
  return new Map([...details].map(([row, detail]) => [row.value, detail]))
}

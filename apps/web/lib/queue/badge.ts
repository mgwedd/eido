/** What the chat knows about the pending count. */
export type QueueCount =
  | { status: "loading" }
  | { status: "ready"; count: number }
  | { status: "unreachable" }

const MAX_SHOWN = 99

/** The count as shown: nothing at 0, "99+" past the cap. */
export function badgeText(count: number): string | null {
  if (count <= 0) return null
  return count > MAX_SHOWN ? `${MAX_SHOWN}+` : String(count)
}

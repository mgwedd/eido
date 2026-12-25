import { loadNotRun, needsOwner, type NotRunItem } from "@/lib/exec-outcome"
import { loadQueue } from "@/lib/queue/api"
import type { PendingIntent } from "@/lib/today"

export type NeedsYou =
  | { status: "error" }
  | {
      status: "ready"
      intents: PendingIntent[]
      /** How many wait in all; more than are listed when the gate cuts the list. */
      waiting: number
      /** Changes that did not go through and need the owner; null when that could not be read. */
      notRun: NotRunItem[] | null
    }

/**
 * What waits for approval and what did not go through, in one read, so the day never says that
 * nothing waits between the two.
 */
export async function loadNeedsYou(
  signal: AbortSignal
): Promise<NeedsYou | { status: "unauthenticated" }> {
  const [queue, notRun] = await Promise.all([
    loadQueue(signal),
    loadNotRun(signal),
  ])
  if (!queue.ok)
    return { status: queue.status === 401 ? "unauthenticated" : "error" }
  return {
    status: "ready",
    intents: queue.value,
    waiting: queue.total ?? queue.value.length,
    notRun:
      notRun.status === "ready" ? needsOwner(notRun.items, new Date()) : null,
  }
}

/** How many approvals wait. */
export async function loadWaiting(
  signal: AbortSignal
): Promise<
  | { status: "ready"; count: number }
  | { status: "error" }
  | { status: "unauthenticated" }
> {
  const result = await loadQueue(signal)
  if (result.ok)
    return { status: "ready", count: result.total ?? result.value.length }
  return { status: result.status === 401 ? "unauthenticated" : "error" }
}

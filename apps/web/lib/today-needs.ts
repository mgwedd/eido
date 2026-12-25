import { validateGatePendingIntentList } from "@eido/schemas"
import { loadNotRun, needsOwner, type NotRunItem } from "@/lib/exec-outcome"
import { loadQueue } from "@/lib/queue/api"
import type { PendingIntent } from "@/lib/today"
import { tracedFetch } from "@/lib/traced-fetch"

const PENDING_URL = "/api/gate/approvals"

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
  try {
    const [response, notRun] = await Promise.all([
      tracedFetch(PENDING_URL, { cache: "no-store", signal }),
      loadNotRun(signal),
    ])
    if (response.status === 401) return { status: "unauthenticated" }
    if (!response.ok) return { status: "error" }
    const parsed = validateGatePendingIntentList(await response.json())
    if (!parsed.ok) return { status: "error" }
    return {
      status: "ready",
      intents: parsed.value.intents,
      waiting: Math.max(parsed.value.total ?? 0, parsed.value.intents.length),
      notRun:
        notRun.status === "ready" ? needsOwner(notRun.items, new Date()) : null,
    }
  } catch {
    return { status: "error" }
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

import { loadConversation } from "@/lib/ask-search"
import { storedTurns, type StoredTurn } from "@/lib/ask-threads"

/**
 * What is known of a question whose connection dropped: being looked up, not reachable to look
 * up, stored with no answer yet, never stored, or stored and still without an answer long after.
 */
export type DroppedCheck =
  "checking" | "unreachable" | "working" | "missing" | "unanswered"

/** How often a dropped question is looked up again while the page is open. */
export const DROPPED_CHECK_MS = 15_000
/** Past this, core has stopped working on the question rather than being slow. */
export const DROPPED_GIVE_UP_MS = 5 * 60_000
/** How far this device's clock may be ahead of the Mac's. */
const CLOCK_SLACK_MS = 60_000

/**
 * Looks for a dropped question in what core stored for its thread. Core goes on after the
 * connection drops and stores the answer, so a look-up shows it without running the question
 * again. `askedAt` tells the question from an earlier one in the same words.
 */
export async function checkDropped(
  asked: { question: string; askedAt: number },
  threadId: string,
  signal: AbortSignal,
  now: number = Date.now()
): Promise<
  | { status: "answered"; turns: StoredTurn[] }
  | { status: Exclude<DroppedCheck, "checking"> }
> {
  const loaded = await loadConversation(threadId, signal)
  if (loaded.status === "error") return { status: "unreachable" }
  if (loaded.status === "gone") return { status: "missing" }
  const { turns } = loaded.value
  const index = turns
    .map(
      (turn) =>
        turn.role === "user" &&
        turn.text === asked.question &&
        Date.parse(turn.at) >= asked.askedAt - CLOCK_SLACK_MS
    )
    .lastIndexOf(true)
  if (index === -1) return { status: "missing" }
  const next = turns.slice(index + 1).find((turn) => turn.role !== "summary")
  if (next?.role === "assistant")
    return { status: "answered", turns: storedTurns(loaded.value) }
  return {
    status: now - asked.askedAt > DROPPED_GIVE_UP_MS ? "unanswered" : "working",
  }
}

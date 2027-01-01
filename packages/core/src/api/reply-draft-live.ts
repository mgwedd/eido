import type { DatabaseSync } from "node:sqlite"
import { GateRequestError } from "@eido/gate"
import type { IntentClient, IntentStatus } from "@eido/gate"
import type { CoreApiMailLiveIntent } from "@eido/schemas"

/** Gate states after which a draft intent is gone: refused, or the write failed. */
const DEAD_STATES = new Set<IntentStatus["state"]>(["rejected", "failed"])

/** Whether a proposed draft in this gate state still holds its thread. */
export function draftStateIsLive(state: IntentStatus["state"]): boolean {
  return !DEAD_STATES.has(state)
}

/**
 * The gate's status for a stored reply draft intent while the draft is still live, else null.
 * A draft is gone when the gate refused it or its write failed, when its discard executed (#549),
 * or when the gate no longer knows the intent (its store was reset: 404). Any other gate error
 * is thrown.
 */
export async function liveDraftStatus(
  gate: Pick<IntentClient, "status">,
  intentId: string
): Promise<IntentStatus | null> {
  try {
    const status = await gate.status(intentId)
    return draftStateIsLive(status.state) && !status.discarded ? status : null
  } catch (error) {
    if (error instanceof GateRequestError && error.status === 404) return null
    throw error
  }
}

/** A live intent as a row of a list, or a refusal, names it. */
export const liveRow = ({
  id,
  kind,
  tier,
  state,
}: IntentStatus): CoreApiMailLiveIntent => ({ intentId: id, kind, tier, state })

/** The stored draft intent id of each of these threads that has one in `reply_drafts`. */
export function storedDraftIntentIds(
  db: DatabaseSync,
  threadKeys: readonly string[]
): Map<string, string> {
  const ids = new Map<string, string>()
  if (threadKeys.length === 0) return ids
  const rows = db
    .prepare(
      "SELECT thread_key, intent_id FROM reply_drafts WHERE thread_key IN (SELECT value FROM json_each(?))"
    )
    .all(JSON.stringify(threadKeys))
  for (const row of rows) {
    ids.set(String(row["thread_key"]), String(row["intent_id"]))
  }
  return ids
}

/**
 * The threads among these whose stored intent is answered for: its obligation is closed by now or,
 * for a text that no obligation asked for, the owner wrote in the conversation since. Whole seconds,
 * so that both ways of writing a time compare the same.
 */
function answeredThreads(
  db: DatabaseSync,
  threadKeys: readonly string[]
): Set<string> {
  return new Set(
    db
      .prepare(
        `SELECT r.thread_key FROM reply_drafts r
         LEFT JOIN obligations o ON o.id = r.obligation_id
         WHERE r.thread_key IN (SELECT value FROM json_each(?))
           AND CASE WHEN r.obligation_id IS NOT NULL THEN o.status <> 'open' ELSE
             EXISTS (SELECT 1 FROM message_facts f
               JOIN document_text t ON t.sha256 = f.sha256
               WHERE f.chat = r.chat AND f.from_me = 1
                 AND substr(t.occurred_at, 1, 19) >= substr(r.created_at, 1, 19))
             OR EXISTS (SELECT 1 FROM message_answers a WHERE a.chat = r.chat
                 AND substr(a.sent_at, 1, 19) >= substr(r.created_at, 1, 19)) END`
      )
      .all(JSON.stringify(threadKeys))
      .map((row) => String(row["thread_key"]))
  )
}

/**
 * Reads the live intent of a thread, or null. A saved mail draft stays its thread's draft, but a
 * sent mail or text is over once it is answered for: the thread goes on, and the next question in
 * it needs its own.
 */
function liveReader(
  db: DatabaseSync,
  gate: Pick<IntentClient, "status">,
  threadKeys: readonly string[]
): (threadKey: string) => Promise<IntentStatus | null> {
  const stored = storedDraftIntentIds(db, threadKeys)
  const answered = answeredThreads(db, [...stored.keys()])
  return async (threadKey) => {
    const intentId = stored.get(threadKey)
    if (intentId === undefined) return null
    const status = await liveDraftStatus(gate, intentId)
    return status?.state === "executed" &&
      status.kind !== "email.draft" &&
      answered.has(threadKey)
      ? null
      : status
  }
}

/** The live intent of one thread. An error of the gate other than 404 is thrown. */
export const liveIntent = (
  db: DatabaseSync,
  gate: Pick<IntentClient, "status">,
  threadKey: string
): Promise<IntentStatus | null> => liveReader(db, gate, [threadKey])(threadKey)

/** How long a list waits for the gate, for all of its threads together. */
const LIVE_WAIT_MS = 200

/**
 * The live intent of each thread that has one, asked of the gate in parallel. A thread the gate has
 * not answered for within the wait is left out, so a slow gate never holds up a list.
 */
export async function liveIntents(
  db: DatabaseSync,
  gate: Pick<IntentClient, "status">,
  threadKeys: readonly string[],
  waitMs = LIVE_WAIT_MS
): Promise<Map<string, IntentStatus>> {
  const live = new Map<string, IntentStatus>()
  const read = liveReader(db, gate, threadKeys)
  const asked = [...storedDraftIntentIds(db, threadKeys).keys()]
  if (asked.length === 0) return live
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs)
  })
  const answers = Promise.all(
    asked.map(async (key) => {
      try {
        const status = await read(key)
        if (status !== null) live.set(key, status)
      } catch {
        // Unknown for now, which the caller shows as no live intent.
      }
    })
  )
  await Promise.race([answers, limit])
  clearTimeout(timer)
  // A copy: an answer that comes in after the wait changes nothing already given out.
  return new Map(live)
}

/**
 * The threads among these whose stored draft is still live (see liveDraftStatus). When the gate
 * cannot answer for a stored draft (unreachable, or an error other than 404), the draft counts
 * as live: it was live when stored, and a list read must not fail because the gate is down.
 */
export async function threadsWithLiveDraft(
  db: DatabaseSync,
  gate: Pick<IntentClient, "status">,
  threadKeys: readonly string[]
): Promise<Set<string>> {
  const stored = [...storedDraftIntentIds(db, threadKeys).keys()]
  const read = liveReader(db, gate, threadKeys)
  const live = await Promise.all(
    stored.map(async (thread) => {
      try {
        return (await read(thread)) !== null
      } catch {
        return true
      }
    })
  )
  return new Set(stored.filter((_, i) => live[i]))
}

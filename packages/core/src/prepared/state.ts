import type { DatabaseSync } from "node:sqlite"
import type { CoreApiPreparedReplies } from "@eido/schemas"
import type { ThreadKey } from "../digest/thread"
import { currentBriefFingerprint } from "./brief"
import type { ConversationBrief } from "./brief"
import { currentFingerprint } from "./conversation"
import { readPreparation } from "./store"
import type { OwedThread } from "./thread"

type PreparedReply = CoreApiPreparedReplies["replies"][number]

/** The prepared reply of a thread as stored: ready, still being written, or failed. */
export function preparedState(
  db: DatabaseSync,
  thread: OwedThread
): Omit<PreparedReply, "obligationId"> {
  const fingerprint = currentFingerprint(db, thread)
  const { stored, failure } = readPreparation(db, thread.ref)
  if (stored?.fingerprint === fingerprint)
    return { state: "ready", failure: null, preparation: stored.preparation }
  // The one from before the newest mail stays readable until it is replaced.
  const preparation =
    stored === undefined ? null : { ...stored.preparation, outOfDate: true }
  if (failure?.fingerprint === fingerprint)
    return {
      state: "failed",
      failure: { reason: failure.reason, willRetry: failure.retryAt !== null },
      preparation,
    }
  return { state: "preparing", failure: null, preparation }
}

/** What a conversation without an owed reply is about, as stored, with the state of its making. */
export function briefState(
  db: DatabaseSync,
  key: ThreadKey,
  ref: string
): {
  state: PreparedReply["state"]
  brief: (ConversationBrief & { outOfDate: boolean }) | null
} {
  const fingerprint = currentBriefFingerprint(db, key)
  const { stored, brief: made, failure } = readPreparation(db, ref)
  if (made?.fingerprint === fingerprint)
    return { state: "ready", brief: { ...made.brief, outOfDate: false } }
  const state = failure?.fingerprint === fingerprint ? "failed" : "preparing"
  if (made !== undefined)
    return { state, brief: { ...made.brief, outOfDate: true } }
  // The conversation asked something until its question became too old for a draft.
  const { topic, summary, injectionSuspected } = stored?.preparation ?? {}
  return {
    state,
    brief:
      topic === undefined || summary === undefined
        ? null
        : {
            topic,
            summary,
            injectionSuspected: injectionSuspected ?? false,
            outOfDate: true,
          },
  }
}

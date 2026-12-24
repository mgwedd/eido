import type { DatabaseSync } from "node:sqlite"
import type { CoreApiPreparedReplies } from "@eido/schemas"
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

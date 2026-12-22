import type { DatabaseSync } from "node:sqlite"
import type { CoreApiPreparedReplies } from "@eido/schemas"
import { validateCoreApiPreparedReplies } from "@eido/schemas"
import { readPreparation } from "../prepared/store"
import {
  owedThreads,
  replyFingerprint,
  replyTarget,
  threadMails,
} from "../prepared/thread"
import type { OwedThread } from "../prepared/thread"
import { MAX_LIMIT, param } from "./obligations-route"

// GET /replies/prepared?ids=1,2 (#1417): the prepared reply of each open owed reply, as stored. It
// asks no model and proposes nothing.

export const PREPARED_REPLIES_PATH = "/replies/prepared"

type PreparedReply = CoreApiPreparedReplies["replies"][number]

export type PreparedRepliesResult =
  | { ok: true; body: CoreApiPreparedReplies }
  | {
      ok: false
      code: "invalid"
      message: string
      fields: { field: string; message: string }[]
    }

const ID_LIST = /^[1-9][0-9]{0,14}(?:,[1-9][0-9]{0,14})*$/

function stateOf(
  db: DatabaseSync,
  thread: OwedThread
): Omit<PreparedReply, "obligationId"> {
  const mails = threadMails(db, thread.key)
  const fingerprint = replyFingerprint(
    mails,
    replyTarget(mails, thread.anchorSha256)
  )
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

/**
 * One entry per open owed reply, most urgent and newest first, or only those named in `ids`. An id
 * that is not an open owed reply has no entry.
 */
export function preparedRepliesRoute(
  db: DatabaseSync,
  params: URLSearchParams,
  now: Date
): PreparedRepliesResult {
  const raw = param(params, "ids")
  const ids = raw?.split(",").map(Number)
  if (
    raw !== undefined &&
    (!ID_LIST.test(raw) || (ids?.length ?? 0) > MAX_LIMIT)
  )
    return {
      ok: false,
      code: "invalid",
      message: "invalid input",
      fields: [
        {
          field: "ids",
          message: `must be up to ${String(MAX_LIMIT)} obligation ids separated by commas`,
        },
      ],
    }
  const replies: PreparedReply[] = []
  for (const thread of owedThreads(db, now)) {
    if (replies.length >= MAX_LIMIT) break
    const wanted = thread.obligationIds.filter(
      (id) => ids === undefined || ids.includes(id)
    )
    if (wanted.length === 0) continue
    const state = stateOf(db, thread)
    replies.push(
      ...wanted
        .slice(0, MAX_LIMIT - replies.length)
        .map((obligationId) => ({ obligationId, ...state }))
    )
  }
  const checked = validateCoreApiPreparedReplies({ replies })
  if (!checked.ok)
    throw new Error(
      `prepared replies validation failed: ${checked.errors.join("; ")}`
    )
  return { ok: true, body: checked.value }
}

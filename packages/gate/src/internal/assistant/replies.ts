import {
  hideSecrets,
  validateGateAssistantReplyTracking,
  validateGateAssistantWorkFailure,
} from "@eido/schemas"
import { containsAddress } from "../address"
import { isDeterministicSensitive } from "../sensitivity"
import type { SensitivityConfig } from "../sensitivity"
import { onlyKeys, optionalInteger } from "./args"
import type { Args } from "./args"
import { WorkUnavailable } from "./work"
import type { AssistantWork } from "./work"

// reply_tracking (#1337): how much mail the owner owes a reply to or waits on, from core's
// obligation index through the work channel (work.ts). Core sends counts, ages in whole days and
// the oldest threads' counterparty display names and subjects; no address, body or attachment.
// The gate checks the answer against its schema and withholds any thread whose name or subject
// holds a mail address (address.ts, the detector core also applies) or the owner's sensitivity
// rules flag.

export const REPLY_TRACKING_MAX_LIMIT = 25
const DEFAULT_LIMIT = 10
const UNAVAILABLE = "eido cannot answer this right now"

export type ReplyTrackingResult =
  | { outcome: "ok"; value: Record<string, unknown> }
  | { outcome: "failed"; message: string }

const withoutSecrets = (text: string | null): string | null =>
  text === null ? null : hideSecrets(text)

export async function replyTracking(
  args: Args,
  work: AssistantWork | undefined,
  sensitivity: SensitivityConfig
): Promise<ReplyTrackingResult> {
  onlyKeys(args, ["limit"])
  const limit =
    optionalInteger(args, "limit", 1, REPLY_TRACKING_MAX_LIMIT) ?? DEFAULT_LIMIT
  if (work === undefined) return { outcome: "failed", message: UNAVAILABLE }
  let body: unknown
  try {
    body = await work.ask({ kind: "reply_tracking" })
  } catch (error) {
    if (error instanceof WorkUnavailable)
      return { outcome: "failed", message: UNAVAILABLE }
    throw error
  }
  if (validateGateAssistantWorkFailure(body).ok)
    return {
      outcome: "failed",
      message: "eido could not read its reply tracking",
    }
  const answer = validateGateAssistantReplyTracking(body)
  if (!answer.ok)
    return {
      outcome: "failed",
      message: "eido answered in an unexpected shape",
    }
  const threads = answer.value.threads.slice(0, limit).map((thread) =>
    [thread.counterparty, thread.subject].some(
      (text) =>
        text !== null &&
        (containsAddress(text) || isDeterministicSensitive(text, sensitivity))
    )
      ? { direction: thread.direction, days: thread.days, withheld: true }
      : {
          ...thread,
          counterparty: withoutSecrets(thread.counterparty),
          subject: withoutSecrets(thread.subject),
        }
  )
  return {
    outcome: "ok",
    value: { owed: answer.value.owed, waiting: answer.value.waiting, threads },
  }
}

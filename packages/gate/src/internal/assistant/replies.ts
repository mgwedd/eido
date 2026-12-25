import {
  joinReading,
  maskedText,
  maskText,
  seeZone,
  validateGateAssistantReplyTracking,
  validateGateAssistantWorkFailure,
} from "@eido/schemas"
import type { GateAssistantReplyTracking } from "@eido/schemas"
import { containsAddress } from "../address"
import { onlyKeys, optionalInteger } from "./args"
import type { Args } from "./args"
import { datesShown, flagged, HIDDEN, readings } from "./shown"
import type { AssistantContext } from "./types"
import { WorkUnavailable } from "./work"

// reply_tracking (#1337): how much mail the owner owes a reply to or waits on, from core's
// obligation index through the work channel (work.ts). Core sends counts, ages in whole days and
// the oldest threads' counterparty display names and subjects; no address, body or attachment.
// The gate checks the answer against its schema and withholds any thread whose name or subject
// holds a mail address (address.ts, the detector core also applies), or that is on a subject the
// owner hides: by their words for one, or as the model on the Mac judged the mail.

export const REPLY_TRACKING_MAX_LIMIT = 25
const DEFAULT_LIMIT = 10
const UNAVAILABLE = "eido cannot answer this right now"

export type ReplyTrackingResult =
  | { outcome: "ok"; value: Record<string, unknown> }
  | { outcome: "failed"; message: string }

/**
 * What the party gets of a thread nobody can place: a name is not an address, so any line for a
 * person, a company or one email may be this thread's, and the most private of them all holds.
 */
const leastOfMail = (context: AssistantContext) =>
  readings(context, "email").reduce((least, level) => ({
    ...least,
    ...joinReading(least, level),
  }))

type Thread = GateAssistantReplyTracking["threads"][number]

export async function replyTracking(
  args: Args,
  context: AssistantContext
): Promise<ReplyTrackingResult> {
  onlyKeys(args, ["limit"])
  const limit =
    optionalInteger(args, "limit", 1, REPLY_TRACKING_MAX_LIMIT) ?? DEFAULT_LIMIT
  const { work } = context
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
  const level = leastOfMail(context)
  const zone = seeZone(level.see)
  const dated = datesShown(level)
  const options = {
    hide: level.hide,
    terms: context.policy.sensitivity.terms,
  }
  const view = (thread: Thread) => {
    const { direction, counterparty, subject } = thread
    const days = dated ? { days: thread.days } : {}
    const names = counterparty === null ? [] : [counterparty]
    const texts = [...names, subject ?? ""]
    if (
      texts.some(containsAddress) ||
      (level.hide.includes("sensitive") &&
        (thread.sensitive !== false || flagged(context, texts)))
    )
      return { direction, ...days, withheld: true }
    const text = (value: string | null) =>
      value === null ? null : maskedText(maskText(value, { ...options, names }))
    return {
      direction,
      ...days,
      counterparty: level.hide.includes("people") ? HIDDEN : text(counterparty),
      ...(zone === "who" ? {} : { subject: text(subject) }),
    }
  }
  const threads =
    zone === "nothing" || zone === "count"
      ? []
      : answer.value.threads.slice(0, limit).map(view)
  // The age of a thread is its date.
  const sum = ({ count, oldestDays }: GateAssistantReplyTracking["owed"]) =>
    dated ? { count, oldestDays } : { count }
  return {
    outcome: "ok",
    value: {
      owed: sum(answer.value.owed),
      waiting: sum(answer.value.waiting),
      threads,
    },
  }
}

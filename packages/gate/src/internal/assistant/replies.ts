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
import { decideItem } from "../decisions/places"
import { onlyKeys, optionalInteger } from "./args"
import type { Args } from "./args"
import { flagged, HIDDEN } from "./shown"
import type { AssistantContext } from "./types"
import { WorkUnavailable } from "./work"

// reply_tracking (#1337): how much mail the owner owes a reply to or waits on, from core's
// obligation index through the work channel (work.ts). Core sends counts, ages in whole days and
// the oldest threads' counterparty display names and subjects; no address, body or attachment.
// The gate checks the answer against its schema and withholds any thread whose name or subject
// holds a mail address (address.ts, the detector core also applies) or a subject the owner hides.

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
function leastOfMail({ layers, party }: AssistantContext) {
  const now = layers()
  const mail = { area: "email" } as const
  const lines = now
    .flatMap((layer) => layer.lines)
    .filter((line) => line.party === party && line.see !== undefined)
  return [
    ...lines.flatMap(({ thing }) =>
      thing.startsWith("item:email:")
        ? [decideItem(now, party, { ...mail, id: thing.slice(11) })]
        : []
    ),
    ...now
      .flatMap((layer) => layer.groups)
      .filter(
        (group) =>
          group.kind !== "topic" &&
          lines.some((line) => line.thing === `group:${group.id}`)
      )
      .map(({ match }) =>
        decideItem(now, party, {
          ...mail,
          facts: {
            addresses: match.map((entry) =>
              entry.includes("@") ? entry : `any@${entry}`
            ),
            handles: match,
          },
        })
      ),
  ].reduce(
    (least, level) => ({ ...least, ...joinReading(least, level) }),
    decideItem(now, party, mail)
  )
}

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
  const options = {
    hide: level.hide,
    terms: context.policy.sensitivity.terms,
  }
  const view = (thread: Thread) => {
    const { direction, days, counterparty, subject } = thread
    const names = counterparty === null ? [] : [counterparty]
    if (
      [...names, subject ?? ""].some(
        (text) =>
          containsAddress(text) ||
          (level.hide.includes("sensitive") && flagged(context, [text]))
      )
    )
      return { direction, days, withheld: true }
    const text = (value: string | null) =>
      value === null ? null : maskedText(maskText(value, { ...options, names }))
    return {
      direction,
      days,
      counterparty: level.hide.includes("people") ? HIDDEN : text(counterparty),
      ...(zone === "who" ? {} : { subject: text(subject) }),
    }
  }
  const threads =
    zone === "nothing" || zone === "count"
      ? []
      : answer.value.threads.slice(0, limit).map(view)
  return {
    outcome: "ok",
    value: { owed: answer.value.owed, waiting: answer.value.waiting, threads },
  }
}

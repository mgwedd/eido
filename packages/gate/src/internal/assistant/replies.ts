import {
  datesShown,
  joinReading,
  maskedText,
  maskText,
  secretsOf,
  seeZone,
  validateGateAssistantReplyTracking,
  validateGateAssistantWorkFailure,
  widest,
} from "@eido/schemas"
import type { GateAssistantReplyTracking } from "@eido/schemas"
import { containsAddress } from "../address"
import { sensitiveWords } from "../sensitivity"
import { apartNow, rulesHeld } from "./answers"
import { onlyKeys, optionalInteger } from "./args"
import type { Args } from "./args"
import { decideItem } from "../decisions/places"
import { ownMail } from "./own"
import type { OwnMail } from "./own"
import { peopleOn, whoOn } from "./people"
import { datedFirst, datesIn, factsOf, flagged } from "./shown"
import { NOT_FOR_YOU } from "./types"
import type { AssistantContext, ToolResult } from "./types"
import { WorkUnavailable } from "./work"

// reply_tracking (#1337): how much mail the owner owes a reply to or waits on, from core's
// obligation index through the work channel (work.ts). Core counts only the threads the owner's
// rules open to the party, by every mail in each, and sends of some of them the age in whole days,
// the counterparty's display name and the subject; no body or attachment. Who that is and what else
// tells whose stand-in to give (ADR 0025) come along for the gate alone. The gate checks the
// answer against its schema, decides each thread again by the mail to answer, and withholds one
// whose name or subject holds a mail address (address.ts, the detector core also applies), or that
// is on a subject the owner hides: by their words for one, or as the model on the Mac judged the
// mail.

export const REPLY_TRACKING_MAX_LIMIT = 25
const DEFAULT_LIMIT = 10
const DAY_MS = 86_400_000
const UNAVAILABLE = "eido cannot answer this right now"

type Thread = GateAssistantReplyTracking["threads"][number]

export async function replyTracking(
  args: Args,
  context: AssistantContext
): Promise<Exclude<ToolResult, { outcome: "withheld" }>> {
  onlyKeys(args, ["limit"])
  const limit =
    optionalInteger(args, "limit", 1, REPLY_TRACKING_MAX_LIMIT) ?? DEFAULT_LIMIT
  const { work, party } = context
  if (work === undefined) return { outcome: "failed", message: UNAVAILABLE }
  const { layers } = context.access()
  if (widest(layers, "email", party).see === 0) return NOT_FOR_YOU
  const apart = apartNow(context)
  const same = rulesHeld(context)
  let body: unknown
  try {
    body = await work.ask({
      kind: "reply_tracking",
      party,
      layers: [...layers],
      ...(apart === undefined ? {} : { apart }),
    })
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
  // The counts are by the rules core was sent. Closed since, they would still tell of what closed.
  if (!same()) return { outcome: "failed", message: UNAVAILABLE }
  const threads = answer.value.threads
    .map((thread): Decided => {
      const level = levelOf(context, thread)
      const { titled, days } = thread
      // One it wrote to by stand-in, or to an address: it must not learn from it who is who.
      const own = ownMail(
        context,
        titled,
        level.hide,
        days === null
          ? undefined
          : new Date(context.now() - days * DAY_MS).toISOString()
      )
      return own === undefined
        ? { thread, level }
        : { thread, level: { ...level, hide: [...own.hide] }, own }
    })
    .filter(({ level }) => level.see > 0 && seeZone(level.see) !== "count")
  // A password that one subject gives away is hidden in all of them, as `look` does.
  const given = threads.flatMap(({ thread, own }) =>
    own === undefined ? secretsOf([{ text: thread.subject ?? "" }]) : []
  )
  // The age of a thread is its date.
  const ages = datesIn(context, "email") !== "none"
  const sum = ({ count, oldestDays }: GateAssistantReplyTracking["owed"]) =>
    ages ? { count, oldestDays } : { count }
  return {
    outcome: "ok",
    value: {
      owed: sum(answer.value.owed),
      waiting: sum(answer.value.waiting),
      threads: datedFirst(
        threads,
        ({ level }) => datesShown(level),
        ({ thread }) => thread.mail.id
      )
        .slice(0, limit)
        .map((decided) => threadView(context, decided, given)),
    },
  }
}

type Level = Pick<Thread, "see" | "hide">
type Decided = { thread: Thread; level: Level; own?: OwnMail }

/** The less of what core found the whole thread gives and what the mail to answer does. */
const levelOf = (
  { access, party }: AssistantContext,
  { see, hide, mail }: Thread
): Level => {
  const { id, matches } = mail
  const own = decideItem(access().layers, party, {
    area: "email",
    id,
    facts: factsOf(mail),
    matches,
  })
  const least = joinReading({ see, hide }, own)
  return { see: least.see, hide: [...least.hide] }
}

function threadView(
  context: AssistantContext,
  { thread, level: { see, hide }, own }: Decided,
  given: readonly string[]
): Record<string, unknown> {
  const { direction, counterparty, subject, titled, person } = thread
  const words = sensitiveWords(context.policy.sensitivity)
  const about = own?.about(words.terms)
  const days = datesShown({ see, hide }) ? { days: thread.days } : {}
  const names = [
    ...new Set([
      ...[counterparty, person?.name].flatMap((name) => name ?? []),
      ...(thread.names ?? []),
    ]),
  ]
  // One of its own is judged by its own words, which say nothing about the name behind them.
  const texts = about === undefined ? [...names, subject ?? ""] : [about]
  if (
    texts.some(containsAddress) ||
    (hide.includes("sensitive") &&
      (thread.sensitive ||
        flagged(context, [...texts, own === undefined ? (titled ?? "") : ""])))
  )
    return { direction, ...days, withheld: true }
  const people = person === undefined ? [] : [{ ...person, who: true as const }]
  const options = {
    ...peopleOn(context, { hide, people, names }),
    hide,
    names,
    given,
    ...words,
  }
  const text = (value: string | null) =>
    value === null ? null : maskedText(maskText(value, options))
  return {
    direction,
    ...days,
    counterparty: hide.includes("people")
      ? maskedText(whoOn(context, people, own?.whoPlainly))
      : text(counterparty),
    ...(seeZone(see) === "who"
      ? {}
      : { subject: subject === null ? null : (about ?? text(subject)) }),
  }
}

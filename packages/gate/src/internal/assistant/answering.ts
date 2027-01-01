import type { DatabaseSync } from "node:sqlite"
import type { KnownPerson } from "@eido/schemas"
import { filledInPeople } from "../stand-ins/card-note"
import { MOST_NAME } from "../stand-ins/types"
import {
  between,
  namesIn,
  realText,
  RECIPIENT_FIELDS,
  writtenTexts,
} from "../written"
import type { WrittenText } from "../written"
import { ArgumentError } from "./args"
import type { Args } from "./args"
import type { Listening } from "./listening"
import type { AssistantContext } from "./types"

// An answer in a conversation the party hears (ADR 0026) leaves out its subject, and mostly whom it
// goes to. Both come from the email it goes on with, and there a stand-in may be all that the party
// knows of somebody (ADR 0025). So an answer holds what is known of that email's texts, and is one
// with stand-ins when that email was: nothing the party is told of it says who is in it.

const RE = /^re:/i
export const SUBJECT_MAX = 200

/** "Re: Garden plan": what an answer in the conversation is called, so that it stays in the thread. */
const answerSubject = (subject: string): string =>
  (RE.test(subject) ? subject : `Re: ${subject}`).slice(0, SUBJECT_MAX)

const isRecipient = ({ key }: WrittenText): boolean =>
  RECIPIENT_FIELDS.includes(key)

type Begun = {
  /** The texts of the email, when the party named someone in it by a stand-in. */
  written: readonly WrittenText[]
  filledIn: readonly KnownPerson[]
}

function begunByStandIn(db: DatabaseSync, id: string): Begun | undefined {
  const row = db
    .prepare(
      "SELECT written, filled_in FROM intents WHERE id = ? AND wording IS NOT NULL"
    )
    .get(id)
  return row === undefined
    ? undefined
    : {
        written: writtenTexts(row["written"]),
        filledIn: filledInPeople(String(row["filled_in"] ?? "[]")),
      }
}

/** What an answer to this email is called, and the call with what it leaves out. */
export function answering(
  args: Args,
  context: AssistantContext,
  { id, to, subject: sent }: Listening
): { subject: string; context: AssistantContext } {
  const begun = begunByStandIn(context.db, id)
  const given = context.written ?? []
  // Whether an address is one of the people it went to would say who a stand-in is, and so would
  // whether a stand-in is.
  if (
    begun === undefined
      ? given.some((text) => isRecipient(text) && namesIn(text).length > 0)
      : RECIPIENT_FIELDS.some((key) => args[key] !== undefined)
  )
    throw new ArgumentError(
      "leave out to, cc and bcc: an answer with stand-ins goes to whom that email was to"
    )
  const outright = new Set(
    begun?.written
      .filter((text) => isRecipient(text) && namesIn(text).length === 0)
      .map((text) => realText(text).toLowerCase())
  )
  const was = begun?.written.find(({ key }) => key === "subject") ?? {
    key: "subject",
    parts: [sent],
  }
  const [start = "", ...rest] = was.parts
  // Each name counts the same, so that whether there is room says nothing of how long one is.
  const length = between(was).join("").length + namesIn(was).length * MOST_NAME
  const again =
    RE.test(start) || (begun !== undefined && length + 4 > SUBJECT_MAX)
  const subject = again ? sent : answerSubject(sent)
  const written: WrittenText[] = [
    ...given,
    {
      key: "subject",
      parts: again
        ? was.parts
        : begun === undefined
          ? [subject]
          : [`Re: ${start}`, ...rest],
    },
    ...(given.some(({ key }) => key === "to")
      ? []
      : to.map((address) => ({
          key: "to",
          parts:
            begun === undefined || outright.has(address.toLowerCase())
              ? [address]
              : ["", address, ""],
        }))),
  ]
  if (begun === undefined) return { subject, context: { ...context, written } }
  const wording = context.wording ?? context.people?.wording(args)
  if (wording === undefined)
    throw new ArgumentError("eido cannot look that up right now")
  return {
    subject,
    context: {
      ...context,
      written,
      wording,
      filledIn: [
        ...new Map(
          [...begun.filledIn, ...(context.filledIn ?? [])].map((one) => [
            JSON.stringify([one.name, one.address]),
            one,
          ])
        ).values(),
      ],
    },
  }
}

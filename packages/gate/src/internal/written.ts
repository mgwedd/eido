import type { Between, KnownPerson } from "@eido/schemas"
import { MOST_NAME } from "./stand-ins/types"

// The texts a connector wrote in a proposal (ADR 0025), each cut where eido put a name in for a
// stand-in. They are kept beside the proposal in the control database. They name nobody the proposal
// does not, and hold no stand-in: those are only in the sealed file.

/** A text of a proposal by its field: what was written, and between two pieces a name put in. */
export type WrittenText = {
  key: string
  /** The odd ones are the names. A text with no stand-in in it is one piece. */
  parts: readonly string[]
}

/** The text as it went out, with the real people in it. */
export const realText = ({ parts }: WrittenText): string => parts.join("")
export const namesIn = ({ parts }: WrittenText): string[] =>
  parts.filter((_, i) => i % 2 === 1)
export const between = ({ parts }: WrittenText): Between =>
  parts.filter((_, i) => i % 2 === 0)

/**
 * A person's name as it goes into a text: letters, digits and the plain signs of a name, so that
 * no check on the text it stands in comes out differently for one name than for another. Undefined
 * when that leaves no letter.
 */
export function nameInText({ name = "" }: KnownPerson): string | undefined {
  const plain = [
    ...name
      .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
      .replace(/[^\p{L}\p{M}\p{N}.,'"\u2019\u201C\u201D&()+!\u2013-]/gu, " ")
      // "St.Clair" would read as a site.
      .replace(/\.(?=\p{L}{2})/gu, ". ")
      .replace(/(\p{M}{3})\p{M}+/gu, "$1")
      .replace(/ +/g, " ")
      .replace(/^[\p{M} ]+| +$/gu, ""),
  ]
  while (plain.join("").length > MOST_NAME) plain.pop()
  const whole = plain.join("").trimEnd()
  return /\p{L}/u.test(whole) ? whole : undefined
}

/** The fields of a proposal that say whom it goes to. */
export const RECIPIENT_FIELDS: readonly string[] = ["to", "cc", "bcc"]

/**
 * The recipients, in lower case, whom the party named by a stand-in and by nothing else: it cannot
 * know who they are, so nothing it is told may depend on them.
 */
export function onlyByStandIn(
  written: readonly WrittenText[]
): ReadonlySet<string> {
  const addressed = written.filter(({ key }) => RECIPIENT_FIELDS.includes(key))
  const outright = new Set(
    addressed
      .filter(({ parts }) => parts.length === 1)
      .map((entry) => realText(entry).toLowerCase())
  )
  return new Set(
    addressed
      .flatMap(namesIn)
      .map((address) => address.toLowerCase())
      .filter((address) => !outright.has(address))
  )
}

const isText = (value: unknown): value is WrittenText =>
  typeof value === "object" &&
  value !== null &&
  "key" in value &&
  typeof value.key === "string" &&
  "parts" in value &&
  Array.isArray(value.parts) &&
  value.parts.every((part) => typeof part === "string")

/** The texts in a row's `written`. */
export function writtenTexts(json: unknown): WrittenText[] {
  const stored: unknown = JSON.parse(String(json))
  if (!Array.isArray(stored) || !stored.every(isText))
    throw new Error("the stored texts of a proposal are not as eido wrote them")
  return stored
}

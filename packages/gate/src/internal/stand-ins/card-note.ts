import type { KnownPerson } from "@eido/schemas"
import { partyName } from "../decisions/places"

// What the owner reads on the card of a proposal that named people by their stand-ins (ADR 0025).
// It is written for each card from what is stored, and goes nowhere else: whoever proposed it, and
// core, would learn from it who is behind a stand-in.

/** Room for the people on a note, so that all of it fits what the card may hold. */
const MOST_FILLED_IN = 1_000

/** Each with their address: a name is what somebody chose, and can be anybody's. */
function filledInWords(people: readonly KnownPerson[]): string {
  const words = people.map(({ name, address }) =>
    [
      // A name with a quote mark in it must not seem to end before it does.
      ...(name === undefined
        ? []
        : [`"${name.replace(/["\u201C\u201D]/gu, "'")}"`]),
      ...(address === undefined ? [] : [address]),
    ].join(", ")
  )
  const fits = words.filter(
    (_, i) => words.slice(0, i + 1).join("; ").length <= MOST_FILLED_IN
  )
  const more = words.length - fits.length
  return `${fits.join("; ")}${more === 0 ? "" : ` and ${String(more)} more`}`
}

/** Whom eido filled in for a party that knew them only by a stand-in. */
export function filledInNote(
  party: string,
  people: readonly KnownPerson[]
): string {
  const [knows, right] =
    people.length === 1
      ? ["this person only by a stand-in", "it is the right person"]
      : ["these people only by stand-ins", "they are the right people"]
  return `${partyName(party)} knows ${knows}. eido filled in ${filledInWords(people)}. Check that ${right}.`
}

/** Said where the owner's rules would have refused it, had the party known whom it goes to. */
export const closedNote = (party: string, count: number): string =>
  `Your rules do not let ${partyName(party)} write to ${count === 1 ? "this person" : "one of these people"}, and ${partyName(party)} could not know it.`

/**
 * Said on what the owner had approved of an altered change, put up again (ADR 0024), when the same
 * change was proposed since in other words: one with the person in it, and one with a stand-in.
 * eido lets go of it by itself only for the same words, since the party would see that it did.
 */
export const AGAIN_NOTE =
  "The same change was proposed again since, so approving this one as well may make it twice."

const isPerson = (value: unknown): value is KnownPerson =>
  typeof value === "object" &&
  value !== null &&
  (!("name" in value) || typeof value.name === "string") &&
  (!("address" in value) || typeof value.address === "string")

/** The people in a row's `filled_in`. */
export function filledInPeople(json: string): KnownPerson[] {
  const stored: unknown = JSON.parse(json)
  if (!Array.isArray(stored) || !stored.every(isPerson))
    throw new Error("the people of a proposal are not as eido stored them")
  return stored
}

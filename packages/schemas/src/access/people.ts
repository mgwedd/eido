import type { GateAccessRules } from "../generated/types"
import { foldCase, nameWords } from "./exact"
import { entryWithin, foldPlace, groupsOf, matchEntry } from "./groups"
import { foldText } from "./mask-text"
import { standIn } from "./stand-ins"

// The people on an item (ADR 0025): which of them a piece of text names, whose real name the owner
// lets everyone see, and how a stand-in for one is written. Nothing here knows who a stand-in
// stands for; only the gate's sealed table does.

export type KnownPerson = {
  address?: string | undefined
  name?: string | undefined
}

/** Damm's table: the check digit of a number changes with any one digit, and when two swap. */
const DAMM = [
  "0317598642",
  "7092154863",
  "4206871359",
  "1750983426",
  "6123045978",
  "3674209581",
  "5869720134",
  "8945362017",
  "9438617205",
  "2581436790",
] as const

const checkOf = (digits: string): string =>
  [...digits].reduce(
    (row, digit) => DAMM[Number(row)]?.[Number(digit)] ?? "0",
    "0"
  )

/** The number a person's stand-in carries: their place in the table and a check digit. */
export const personNumber = (place: number): number =>
  Number(`${String(place)}${checkOf(String(place))}`)

export const personStandIn = (letters: string, n: number): string =>
  standIn("Person", letters, n)

/** A stand-in exactly as it was given out, or undefined: one with a digit changed is none. */
export function readPersonStandIn(
  text: string
): { letters: string; n: number } | undefined {
  const [, letters, digits] =
    /^\[Person ([A-Z]{3})([1-9]\d{1,8})\]$/.exec(text) ?? []
  return letters === undefined ||
    digits === undefined ||
    checkOf(digits) !== "0"
    ? undefined
    : { letters, n: Number(digits) }
}

const plain = (text: string) =>
  foldCase(foldText(text)).replace(/\s+/gu, " ").trim()
const wordsOf = (name: string) => nameWords(name).map((word) => foldCase(word))

/** The words that name someone: of their name, or of the front of their address when it has none. */
const wordsFor = ({ name, address = "" }: KnownPerson): string[] =>
  wordsOf(
    name ??
      address
        .slice(0, Math.max(0, address.lastIndexOf("@")))
        .replace(/[._+-]/gu, " ")
  )

/**
 * Which of an item's people a piece of its text names, by address, by whole name, or by a part of a
 * name that only one of them has. Undefined when that is nobody, or could be two.
 */
export function personIn<Person extends KnownPerson>(
  people: readonly Person[],
  text: string
): Person | undefined {
  const wanted = plain(text)
  if (wanted === "") return undefined
  const place = foldPlace(text)
  const only = (found: readonly Person[]) =>
    found.length === 1 ? found[0] : undefined
  const exact = people.filter(
    ({ name = "", address }) =>
      (address !== undefined && place === foldPlace(address)) ||
      wanted === plain(name)
  )
  if (exact.length > 0) return only(exact)
  const words = wordsOf(text)
  return words.length === 0
    ? undefined
    : only(
        people.filter((person) => {
          const own = wordsFor(person)
          return words.every((word) => own.includes(word))
        })
      )
}

/** One entry of a person or company whose real name always shows. */
type Listing = {
  id: string
  name: string
  entry: string
  /** Whoever it matches is the one meant. Behind a domain is anyone who writes from it. */
  sure: boolean
}

const listingsOf = (rules: GateAccessRules): Listing[] =>
  rules.groups.flatMap(({ id, kind, name, match, showName }) =>
    showName === true && (kind === "person" || kind === "company")
      ? match.flatMap((entry) => {
          const is = matchEntry(entry)
          return is === undefined
            ? []
            : [
                {
                  id,
                  name,
                  entry,
                  sure: kind === "person" && !("domain" in is),
                },
              ]
        })
      : []
  )

const sameName = (a: string, b: string) => plain(a) === plain(b)

/** What every layer lists, as narrowly as the narrowest of them. */
const listedIn = ([first, ...rest]: readonly GateAccessRules[]): Listing[] =>
  first === undefined
    ? []
    : rest.reduce<Listing[]>((found, layer) => {
        const own = listingsOf(layer)
        return found.flatMap((a) =>
          own.flatMap((b) => {
            if (a.id !== b.id || !sameName(a.name, b.name)) return []
            const sure = a.sure && b.sure
            if (entryWithin(a.entry, b.entry)) return [{ ...a, sure }]
            return entryWithin(b.entry, a.entry) ? [{ ...b, sure }] : []
          })
        )
      }, listingsOf(first))

/**
 * What a person is listed by. Someone behind a domain is listed only by the listed name: everyone
 * else there stays hidden.
 */
function listed(
  listings: readonly Listing[],
  { address, name }: KnownPerson
): Listing | undefined {
  if (listings.length === 0 || address === undefined) return undefined
  const groups = listings.map(({ entry }, index) => ({
    id: String(index),
    kind: "person" as const,
    name: "",
    match: [entry],
    about: "",
    areas: [],
  }))
  return groupsOf([{ edition: 1, dial: 0, groups, lines: [] }], {
    addresses: [address],
    handles: [address],
  })
    .filter(({ sure }) => sure === 100)
    .map(({ id }) => listings[Number(id)])
    .find(
      (listing) =>
        listing !== undefined &&
        (listing.sure || (name !== undefined && sameName(name, listing.name)))
    )
}

/**
 * The groups that make a real name show in `after` that `before` kept hidden: one more name, or one
 * more person it belongs to.
 */
export function newlyListed(
  before: readonly GateAccessRules[],
  after: readonly GateAccessRules[]
): string[] {
  const had = listedIn(before)
  const isNew = (one: Listing) =>
    !had.some((old) => sameName(old.name, one.name)) ||
    !had.some(
      (old) =>
        entryWithin(one.entry, old.entry) &&
        (old.sure || (!one.sure && sameName(old.name, one.name)))
    )
  return [
    ...new Set(
      listedIn(after)
        .filter(isNew)
        .map(({ id }) => id)
    ),
  ]
}

/** Whether this person's real name always shows, whatever a rule hides. */
export const isListed = (
  layers: readonly GateAccessRules[],
  person: KnownPerson
): boolean => listed(listedIn(layers), person) !== undefined

/** The name a listed person goes by: their own on the item, or else the one the owner gave them. */
export function listedName(
  layers: readonly GateAccessRules[],
  person: KnownPerson
): string | undefined {
  const listing = listed(listedIn(layers), person)
  return listing === undefined ? undefined : (person.name ?? listing.name)
}

/**
 * The names to leave readable in an item with these people: the listed ones, and the parts of a
 * listed person's name that nobody else on it shares. `people` are those it is from or with, and
 * `names` all the names on it. A name that one of those people bears who is not the listed one is
 * left out, since anyone can call themselves anything.
 */
export function namesShown(
  layers: readonly GateAccessRules[],
  people: readonly KnownPerson[],
  names: readonly string[] = []
): string[] {
  const listings = listedIn(layers)
  if (listings.length === 0) return []
  const shown = people.filter(
    (person) => listed(listings, person) !== undefined
  )
  const others = people.filter((person) => !shown.includes(person))
  const taken = new Set(others.map(({ name }) => plain(name ?? "")))
  const own = new Set(
    shown.flatMap(({ address, name = "" }) => [
      ...wordsOf(name),
      ...wordsFor({ address }),
    ])
  )
  const shared = new Set([
    ...others.flatMap(wordsFor),
    ...names.map(wordsOf).flatMap((words) =>
      // Not the listed person's own name over again.
      words.every((word) => own.has(word)) ? [] : words
    ),
  ])
  const whole = [
    ...listings.map((listing) => listing.name),
    ...shown.flatMap(({ name }) => name ?? []),
  ]
  return [
    ...new Set([
      ...whole.filter((name) => !taken.has(plain(name))),
      ...shown.flatMap(({ name = "" }) =>
        nameWords(name).filter((word) => !shared.has(foldCase(word)))
      ),
    ]),
  ]
}

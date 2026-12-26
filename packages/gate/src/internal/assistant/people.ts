import {
  foldPlace,
  foldText,
  isListed,
  namesShown,
  onlyNames,
  PERSON_STAND_IN,
  personIn,
  personNumber,
  personStandIn,
  whoShown,
} from "@eido/schemas"
import type {
  AccessHide,
  AccessSegment,
  KnownPerson,
  PeopleOptions,
} from "@eido/schemas"
import { containsAddress } from "../address"
import type { NamedPerson, ReaderPeople } from "../stand-ins/types"
import type { AssistantContext } from "./types"

// What a reader gets in the place of the people a rule hides (ADR 0025): the same stand-in for the
// same person every time, or the real name of someone the owner lists. Every text that goes to the
// party is masked with what this makes, so no tool decides about a person itself.

type Reader = Pick<AssistantContext, "access" | "people">
type OnItem = NamedPerson & { who?: true }

/** One item: what is hidden of it, and who eido knows to be on it. */
type ItemPeople = {
  hide: readonly AccessHide[]
  people?: readonly OnItem[]
  /** Every name on it, those that go with nobody's address too. */
  names?: readonly string[]
  /** Hidden people are only hidden: a stand-in could answer a guess that the party wrote itself. */
  plainly?: boolean
}

const plain = (text = "") => foldText(text).toLowerCase().trim()

/** What tells two people apart: their address, and a name only where there is none. */
const keyOf = ({ address, name }: KnownPerson): string =>
  address === undefined ? `name:${plain(name)}` : foldPlace(address)

/** Each person once, though two headers may name them, by the first name that came with them. */
function eachPerson(people: readonly OnItem[]): ReadonlyMap<string, OnItem> {
  const out = new Map<string, OnItem>()
  for (const person of people) {
    const key = keyOf(person)
    const known = out.get(key)
    if (known?.name === undefined) out.set(key, { ...known, ...person })
  }
  return out
}

/**
 * The table for texts that may not be shown after all: how many people were given a stand-in shows
 * in the next number, so one that is never shown must not take one. `people` writes another number
 * for each, which no real one is, and `settle` gives those that are in what is shown.
 */
export function givenLater(table: ReaderPeople | undefined): {
  people: ReaderPeople | undefined
  settle: (shown: string) => string
} {
  if (table === undefined)
    return { people: undefined, settle: (shown) => shown }
  /** What stands for each for now, and all that was known of them. */
  const asked = new Map<string, { as: string; known: NamedPerson[] }>()
  return {
    people: {
      ...table,
      give: (person) => {
        const key = keyOf(person)
        const { as, known } = asked.get(key) ?? {
          as: personStandIn(table.letters(), noNumber(asked.size + 1)),
          known: [],
        }
        asked.set(key, { as, known: [...known, person] })
        return as
      },
    },
    settle: (shown) => {
      const people = new Map(
        [...asked.values()].map(({ as, known }) => [as, known])
      )
      return shown.replace(new RegExp(PERSON_STAND_IN, "gu"), (as) => {
        const given = people.get(as)?.map((person) => table.give(person))
        return given?.at(-1) ?? as
      })
    },
  }
}

/** A number with a check digit that is wrong. */
function noNumber(place: number): number {
  const n = personNumber(place)
  return n % 10 === 9 ? n - 9 : n + 1
}

/** How the texts of one item treat people for this reader. */
export function peopleOn(
  { access, people: table }: Reader,
  { hide, people = [], names = [], plainly = false }: ItemPeople
): PeopleOptions {
  const { layers } = access()
  const known = [...eachPerson(people).values()]
  const shown = namesShown(
    layers,
    known.filter(({ address }) => address !== undefined),
    names
  )
  if (table === undefined) return { shown }
  const options = { shown, letters: table.letters() }
  if (plainly || !hide.includes("people")) return options
  // A name that no address goes with can be anyone's: a part of it that someone else has too is
  // nobody's for certain.
  const unplaced = names
    .filter(
      (name) =>
        !people.some(
          ({ address, name: own }) =>
            plain(own) === plain(name) ||
            personIn([{ address }], name) !== undefined
        )
    )
    .map((name): OnItem => ({ name }))
  const named = [...known, ...unplaced]
  return {
    ...options,
    standFor: (value) => {
      const found = personIn(named, value)
      return found !== undefined &&
        known.includes(found) &&
        !isListed(layers, found)
        ? table.give(found)
        : undefined
    },
  }
}

/** Who an item is from or with, where people are hidden. Whoever core names nobody for stays hidden. */
export function whoOn(
  { access, people: table }: Reader,
  people: readonly OnItem[],
  plainly = false
): AccessSegment[] {
  return whoShown(
    access().layers,
    people,
    table === undefined || plainly
      ? undefined
      : (person) =>
          table.give(
            people.find((one) => keyOf(one) === keyOf(person)) ?? person
          )
  )
}

/**
 * The other side of a payment, whom eido knows by nothing but what the bank wrote: nobody where that
 * holds a name the owner lists, which then shows, and nobody where it is no name.
 */
export function payee({ access }: Reader, who: string | undefined): OnItem[] {
  return who === undefined ||
    !/\p{L}/u.test(who) ||
    containsAddress(who) ||
    onlyNames(who, namesShown(access().layers, [])).some(
      (segment) => "text" in segment
    )
    ? []
    : [{ name: who, who: true }]
}

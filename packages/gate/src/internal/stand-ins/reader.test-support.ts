import { personNumber, personStandIn } from "@eido/schemas"
import type { KnownPerson } from "@eido/schemas"
import { payloadHash } from "../canonical"
import type { NamedPerson, ReaderPeople } from "./types"

const keyOf = ({ address, name = "" }: KnownPerson): string =>
  (address ?? `name:${name}`).normalize("NFKC").toLowerCase().trim()

export type FakePeople = ReaderPeople & {
  /** New letters and an empty table, as when the owner starts over. No number is given again. */
  startOver: (letters: string) => void
  /** How many people have a stand-in. */
  count: () => number
  /** Every text that was kept as the reader wrote it. */
  kept: () => string[]
}

/** One reader's table of stand-ins, kept in memory: what the sealed one does, without the seal. */
export function fakePeople(
  known: readonly KnownPerson[] = [],
  first = "KQR"
): FakePeople {
  let letters = first
  let last = 0
  const table = new Map<number, NamedPerson>()
  const texts = new Map<string, readonly string[]>()
  const people: FakePeople = {
    letters: () => letters,
    give: (person) => {
      const [n, had] = [...table].find(
        ([, one]) => keyOf(one) === keyOf(person)
      ) ?? [personNumber(++last), undefined]
      const better = person.own === true && had?.own !== true
      table.set(
        n,
        had?.name === undefined || (better && person.name !== undefined)
          ? { ...had, ...person }
          : had
      )
      return personStandIn(letters, n)
    },
    find: (n) => table.get(n),
    wording: (args) => payloadHash(["a key of its own", args]),
    wrote: (wording, written) => {
      texts.set(wording, written)
    },
    written: (wording) => texts.get(wording),
    startOver: (next) => {
      letters = next
      table.clear()
    },
    count: () => table.size,
    kept: () => [...texts.values()].flat(),
  }
  for (const person of known) people.give(person)
  return people
}

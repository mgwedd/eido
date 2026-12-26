import type { KnownPerson } from "@eido/schemas"

// What the assistant's tools see of the sealed table of stand-ins (ADR 0025): one reader's own part
// of it, with the key already read. store.ts keeps the table.

/** The longest name that is kept, in code points, and what a stand-in in a text counts as. */
export const MOST_NAME = 60

/** `own` when the name is what they call themselves, and not what somebody else does. */
export type NamedPerson = KnownPerson & { own?: true }

export type ReaderPeople = {
  /** The letters in this reader's stand-ins. */
  letters: () => string
  /** What stands for this person with the reader, the same every time; a new one is written down. */
  give: (person: NamedPerson) => string
  /** Whoever a stand-in's number stands for with this reader; undefined for one it was not given. */
  find: (n: number) => NamedPerson | undefined
  /**
   * What tells a proposal's arguments as the reader wrote them from any others: a hash that only the
   * key of the table makes, so that nobody can try out what it is of.
   */
  wording: (args: unknown) => string
  /**
   * Keeps the texts of a proposal as the reader wrote them, by its `wording`, so that it reads them
   * back that way once the real people are in them.
   */
  wrote: (wording: string, texts: readonly string[]) => void
  /** Those texts; undefined when they are not kept, or do not open. */
  written: (wording: string) => readonly string[] | undefined
}

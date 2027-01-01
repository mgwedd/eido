import {
  foldText,
  hasWords,
  likeStandIn,
  PERSON_STAND_IN,
  readPersonStandIn,
  restoreText,
  UNSPACED,
} from "@eido/schemas"
import type { GateCleanItem, Intent, KnownPerson } from "@eido/schemas"
import { MOST_NAME } from "../stand-ins/types"
import type { ReaderPeople } from "../stand-ins/types"
import {
  between,
  nameInText,
  namesIn,
  onlyByStandIn,
  realText,
  RECIPIENT_FIELDS,
} from "../written"
import type { WrittenText } from "../written"
import { ArgumentError, isRecord } from "./args"
import type { Args } from "./args"
import { recipients } from "./email"
import { plainAddress } from "./email-rules"

// Puts the real person back where a proposal names one by their stand-in (ADR 0025). It runs once,
// before the tool: from there on the proposal holds the person, and so does all that the owner is
// shown and signs. What is not exactly a stand-in the party was given is refused, never guessed.
//
// Nothing the party is told here may depend on who a stand-in stands for: not on a guess that
// happens to be right, and not on how long or how unusual the name is. So lengths, places and
// repeats are checked on what the party wrote, and a name goes in as one that every later check
// lets pass.

/**
 * Where a stand-in is part of a text, and the person's name goes in. In the fields for recipients
 * (`RECIPIENT_FIELDS`) it is their address.
 */
export const TEXT_FIELDS = [
  "title",
  "notes",
  "subject",
  "body",
  "location",
  "checklist",
  "tags",
  "text",
] as const

const unknown = (written: string) =>
  new ArgumentError(
    `eido does not know ${written.slice(0, 60)}. Write a stand-in exactly as eido gave it; earlier ones stop working when the owner starts over`
  )

const WRITTEN = new RegExp(PERSON_STAND_IN, "g")
const GAP = "[\\s-]{0,4}"
/** A stand-in for a person with any letters. "[Person 1]" is none. */
const LOOKS = `\\[\\s{0,4}person${GAP}[B-DF-HJKMNP-TV-XZ]{3}${GAP}\\d{2,9}\\s{0,4}\\]`

/**
 * What in a text looks like a stand-in for a person, or carries this party's letters. Without the
 * brackets only its own letters count: "In-person CPR101 class" is a text like any other.
 */
function lookalike(
  text: string,
  people: ReaderPeople | undefined
): string | undefined {
  const own = people?.letters()
  const looks =
    own === undefined
      ? [LOOKS]
      : [LOOKS, likeStandIn(own), `\\[\\s{0,4}person${GAP}${own}\\s{0,4}\\]`]
  return new RegExp(looks.join("|"), "iu").exec(foldText(text))?.[0]
}

/** A line break and a tab are text. Any other of these can end a field where an app keeps it. */
const CONTROL = /(?![\t\n]|\r\n)\p{Cc}/u

/** Refuses a proposal with a control character in any of its texts, before anything reads it. */
function withoutControls(value: unknown): void {
  if (typeof value === "string" && CONTROL.test(value))
    throw new ArgumentError("a text holds a control character; use plain text")
  if (typeof value === "object" && value !== null)
    Object.values(value).forEach(withoutControls)
}

/** The table a text or an address with a stand-in is read by. */
function known(people: ReaderPeople | undefined): ReaderPeople {
  if (people === undefined)
    throw new ArgumentError("eido cannot look that up right now")
  return people
}

function personOf(
  written: string,
  people: ReaderPeople
): { n: number; person: KnownPerson } | undefined {
  const read = readPersonStandIn(written)
  if (read === undefined || read.letters !== people.letters()) return undefined
  const person = people.find(read.n)
  return person === undefined ? undefined : { n: read.n, person }
}

/** A part of a word, in a script that puts spaces between words. */
const PART = `(?![${UNSPACED}])[\\p{L}\\p{N}]`
/** What makes one word, one letter or one address of a stand-in and the text on either side. */
const RUNS_IN = new RegExp(
  `(?:${PART}\\p{M}*|[\\p{L}\\p{N}]\\.|\\b(?:mailto|tel|sms):)$`,
  "iu"
)
const RUNS_ON = new RegExp(
  `^(?:${PART}|[\\p{M}\\p{Default_Ignorable_Code_Point}]|\\.[\\p{L}\\p{N}[])`,
  "iu"
)

/** Stands for any name while the places are checked, so that the answer is the same for each. */
const ANYONE = "A B"

type Piece = { text: string } | { name: string; person: KnownPerson }

/** A text with its stand-ins read, or undefined when nothing in it looks like one. */
function piecesOf(
  text: string,
  given: ReaderPeople | undefined
): Piece[] | undefined {
  if (lookalike(text, given) === undefined) return undefined
  const people = known(given)
  const found = new Map<number, KnownPerson>()
  for (const [written] of text.matchAll(WRITTEN)) {
    const one = personOf(written, people)
    if (one === undefined) throw unknown(written)
    found.set(one.n, one.person)
  }
  const items = [...found.keys()].map((n): GateCleanItem => ({
    n,
    type: "Person",
    value: ANYONE,
  }))
  const { pieces } = restoreText(
    text,
    [{ letters: people.letters(), items }],
    [],
    {}
  )
  let at = 0
  return pieces.map(({ kind, raw }): Piece => {
    const before = text.slice(0, at)
    at += raw.length
    const one = personOf(raw, people)
    if (one === undefined) {
      const near = lookalike(raw, people)
      if (near !== undefined) throw unknown(near)
      return { text: raw }
    }
    if (kind !== "back" || RUNS_IN.test(before) || RUNS_ON.test(text.slice(at)))
      throw new ArgumentError(
        `eido puts no name where ${raw} stands: it is in a link or an address, or runs into what is beside it`
      )
    const name = nameInText(one.person)
    if (name === undefined)
      throw new ArgumentError(`eido has no name to write for ${raw}`)
    return { name, person: one.person }
  })
}

/** What was written, and in every second place a name that was put in. */
const cutAtNames = (pieces: readonly Piece[]): string[] =>
  pieces.reduce<string[]>(
    (parts, piece) =>
      "name" in piece
        ? [...parts, piece.name, ""]
        : [...parts.slice(0, -1), `${parts.at(-1) ?? ""}${piece.text}`],
    [""]
  )

/**
 * Whether a text the party was shown is, with its stand-ins turned back, exactly the one that is
 * there. Then it has seen all of it that it needs to write it again.
 */
export function standsForAll(
  shown: string,
  value: string,
  people: ReaderPeople | undefined
): boolean {
  try {
    const pieces = piecesOf(shown, people)
    return pieces !== undefined && cutAtNames(pieces).join("") === value
  } catch (error) {
    if (error instanceof ArgumentError) return false
    throw error
  }
}

/** The most characters a tool takes in a text field, or in each entry of a list of them. */
function mostIn(
  inputSchema: Record<string, unknown>,
  key: string
): number | undefined {
  const { properties } = inputSchema
  const field = isRecord(properties) ? properties[key] : undefined
  if (!isRecord(field)) return undefined
  const { maxLength } = isRecord(field["items"]) ? field["items"] : field
  return typeof maxLength === "number" ? maxLength : undefined
}

/** Where a text also shows on other items, which nobody can tell it was written on by stand-in. */
const showsElsewhere = (proposes: Intent["kind"] | undefined, key: string) =>
  key === "tags" || (key === "title" && proposes === "things.add_project")

/** A text as it was written, and with the people in it that its stand-ins stand for. */
type Written = WrittenText & { raw: string; people?: readonly KnownPerson[] }

/**
 * The recipients with each stand-in's address in its place, and each entry as it was written.
 * Someone named twice, by a stand-in and by address, is one recipient, where they come first: to
 * say so would confirm a guess.
 */
function recipientsBack(
  args: Args,
  people: ReaderPeople | undefined
): { args: Args; written: Written[] } {
  const entries = RECIPIENT_FIELDS.flatMap((key) => {
    const list = args[key]
    return Array.isArray(list)
      ? list.map((entry: unknown) => ({ key, entry }))
      : []
  }).map(({ key, entry }) => {
    if (
      typeof entry !== "string" ||
      plainAddress(entry) !== undefined ||
      lookalike(entry, people) === undefined
    )
      return { key, entry, raw: String(entry), standIn: undefined }
    if (entry.match(WRITTEN)?.[0] !== entry)
      throw new ArgumentError(
        `each ${key} entry must be one address, or one stand-in alone, exactly as eido gave it`
      )
    const one = personOf(entry, known(people))
    if (one === undefined) throw unknown(entry)
    const address = plainAddress(one.person.address ?? "")
    if (address === undefined)
      throw new ArgumentError(`eido has no email address for ${entry}`)
    return { key, entry: address, raw: entry, standIn: one.person }
  })
  const written = entries.map(({ key, entry, raw, standIn }) => ({
    key,
    raw,
    ...(standIn === undefined
      ? { parts: [raw] }
      : { parts: ["", String(entry), ""], people: [standIn] }),
  }))
  if (entries.every(({ standIn }) => standIn === undefined))
    return { args, written }
  const listed = (from: readonly { key: string; entry: unknown }[]) => ({
    ...args,
    ...Object.fromEntries(
      RECIPIENT_FIELDS.filter((key) => Array.isArray(args[key])).map((key) => [
        key,
        from.filter((one) => one.key === key).map(({ entry }) => entry),
      ])
    ),
  })
  // Counted, and searched for repeats, as if each stand-in were someone else.
  recipients(
    listed(
      entries.map(({ key, entry, standIn }, index) => ({
        key,
        entry:
          standIn === undefined
            ? entry
            : `person-${String(index)}@stand-in.invalid`,
      }))
    )
  )
  const seen = new Set<string>()
  return {
    written,
    args: listed(
      entries.filter(({ entry }) => {
        const address = plainAddress(String(entry))?.toLowerCase() ?? ""
        if (seen.has(address)) return false
        seen.add(address)
        return true
      })
    ),
  }
}

const eachOnce = (people: readonly KnownPerson[]): KnownPerson[] => [
  ...new Map(people.map((one) => [JSON.stringify(one), one])).values(),
]

export type TurnedBack = {
  /** The arguments of the proposal, with the people its stand-ins stand for. */
  args: Args
  /** Every text of it, cut where a name was put in. */
  written: readonly WrittenText[]
  /**
   * Set when there were stand-ins: what tells these arguments as written from others, the texts as
   * written, in the order of `written`, and whom eido filled in, each once.
   */
  byStandIn?: {
    wording: string
    raw: readonly string[]
    filledIn: readonly KnownPerson[]
  }
}

/** Reads a proposal's arguments, and puts the people in that its stand-ins stand for. */
export function turnBack(
  {
    inputSchema,
    proposes,
  }: { inputSchema: Record<string, unknown>; proposes?: Intent["kind"] },
  args: Args,
  people: ReaderPeople | undefined
): TurnedBack {
  withoutControls(args)
  const written: Written[] = []
  const back = (key: string, value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((entry) => back(key, entry))
    const most = mostIn(inputSchema, key)
    if (typeof value !== "string" || most === undefined) return value
    const pieces = piecesOf(value, people)
    if (pieces === undefined) {
      written.push({ key, raw: value, parts: [value] })
      return value
    }
    const length = pieces.reduce(
      (all, piece) => all + ("name" in piece ? MOST_NAME : piece.text.length),
      0
    )
    if (length > most)
      throw new ArgumentError(
        `${key} must be at most ${String(most)} characters, and a stand-in counts as ${String(MOST_NAME)}`
      )
    if (proposes === "messages.send")
      throw new ArgumentError(
        "eido puts no name in a text message: the conversation would show it to you. Write it without the name"
      )
    if (showsElsewhere(proposes, key))
      throw new ArgumentError(
        `eido puts no name in ${key === "tags" ? "a tag" : "the title of a project"}: it would show on other items too. Name the person in the notes`
      )
    const text: Written = {
      key,
      raw: value,
      parts: cutAtNames(pieces),
      people: pieces.flatMap((piece) => ("name" in piece ? piece.person : [])),
    }
    // By nothing but a name it could be any other mail or item (own.ts).
    if ((key === "subject" || key === "title") && !hasWords(between(text)))
      throw new ArgumentError(
        `say in the ${key} what it is about, beside the stand-in`
      )
    written.push(text)
    return realText(text)
  }
  const texts = Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      key,
      TEXT_FIELDS.some((field) => field === key) ? back(key, value) : value,
    ])
  )
  const addressed = recipientsBack(texts, people)
  written.push(...addressed.written)
  const filledIn = written.flatMap(({ people: named = [] }) => named)
  // How much of the replies is heard is for the owner to say, so it makes no other email of it.
  const said = { ...args }
  delete said["replies"]
  return {
    args: filledIn.length === 0 ? args : addressed.args,
    written: written.map(({ key, parts }) => ({ key, parts })),
    ...(filledIn.length === 0
      ? {}
      : {
          byStandIn: {
            wording: known(people).wording(said),
            raw: written.map(({ raw }) => raw),
            // The recipients first, whom the owner has to look at most.
            filledIn: eachOnce([
              ...addressed.written.flatMap(({ people: to = [] }) => to),
              ...filledIn,
            ]),
          },
        }),
  }
}

/** A suggested routine's arguments with the people its stand-ins stand for. */
export type RoutineTurnedBack = {
  args: Args
  /**
   * The same with a made-up person where each stand-in stood. What is wrong with a routine is said
   * of this one, so that no answer depends on who was named.
   */
  probe: Args
  /** Set when there were stand-ins. */
  byStandIn?: {
    /** Tells a routine with stand-ins, as written, from the same one with the people written out. */
    wording: string
    /** The recipients, in lower case, that a stand-in named. */
    addresses: readonly string[]
    /**
     * For each step, the recipients that only a stand-in named in it. A step is judged by what is
     * written in it alone, so that no other step can say who a stand-in stands for.
     */
    unseen: readonly ReadonlySet<string>[]
    /** Whom eido filled in, each once, for the owner alone. */
    filledIn: readonly KnownPerson[]
  }
}

const inRoutine = () =>
  new ArgumentError(
    "eido puts no name in what a routine writes or asks: what it makes would show the name to you. Write it without the name; only the routine's name, a person's name and the recipients may hold a stand-in"
  )

/** The most a routine's name and a person's name take (`ROUTINE_INPUT_SCHEMA`). */
const MOST_LABEL = 80

/**
 * As `turnBack`, for `propose_routine`. A stand-in goes only where nothing the routine makes would
 * show the person to the party: its name, a person's name, whom its emails go to and whose mail it
 * waits for. What it writes or asks on each run takes none.
 */
export function turnBackRoutine(
  args: Args,
  people: ReaderPeople | undefined
): RoutineTurnedBack {
  withoutControls(args)
  const filledIn: KnownPerson[] = []
  const addresses = new Set<string>()
  const unseen: ReadonlySet<string>[] = []
  let made = 0
  const madeUp = () => `person-${String(++made)}@stand-in.invalid`

  const label = (value: unknown): [unknown, unknown] => {
    if (typeof value !== "string") return [value, value]
    const pieces = piecesOf(value, people)
    if (pieces === undefined) return [value, value]
    const length = pieces.reduce(
      (all, piece) => all + ("name" in piece ? MOST_NAME : piece.text.length),
      0
    )
    if (length > MOST_LABEL)
      throw new ArgumentError(
        `a name must be at most ${String(MOST_LABEL)} characters, and a stand-in counts as ${String(MOST_NAME)}`
      )
    filledIn.push(
      ...pieces.flatMap((piece) => ("name" in piece ? piece.person : []))
    )
    return [
      realText({ key: "name", parts: cutAtNames(pieces) }),
      pieces.map((piece) => ("name" in piece ? ANYONE : piece.text)).join(""),
    ]
  }

  const matched = (value: unknown): [unknown, unknown] => {
    if (!Array.isArray(value)) return [value, value]
    const real: unknown[] = []
    const probe: unknown[] = []
    const seen = new Set<string>()
    // Apart for the probe: what a stand-in stands for drops nothing that is checked in its place.
    const probed = new Set<string>()
    for (const entry of value as readonly unknown[]) {
      if (
        typeof entry !== "string" ||
        plainAddress(entry) !== undefined ||
        lookalike(entry, people) === undefined
      ) {
        const written = String(entry).toLowerCase()
        if (!probed.has(written)) probe.push(entry)
        probed.add(written)
        if (!seen.has(written)) real.push(entry)
        seen.add(written)
        continue
      }
      const back = recipientsBack({ to: [entry] }, people)
      const [address = ""] = back.args["to"] as readonly string[]
      filledIn.push(...back.written.flatMap(({ people: to = [] }) => to))
      probe.push(madeUp())
      // Someone named twice is one, without a word about it.
      if (seen.has(address.toLowerCase())) continue
      seen.add(address.toLowerCase())
      real.push(address.toLowerCase())
    }
    return [real, probe]
  }

  const peopleIn = (value: unknown): [unknown, unknown] => {
    if (!isRecord(value)) return [value, value]
    const name = label(value["name"])
    const match = matched(value["match"])
    return [0, 1].map((i) => ({
      ...value,
      ...("name" in value ? { name: name[i] } : {}),
      ...("match" in value ? { match: match[i] } : {}),
    })) as [unknown, unknown]
  }

  const timing = (value: unknown): [unknown, unknown] => {
    if (!isRecord(value) || !("people" in value)) return [value, value]
    const [real, probe] = peopleIn(value["people"])
    return [
      { ...value, people: real },
      { ...value, people: probe },
    ]
  }

  const stepOf = (step: unknown, place: number): [unknown, unknown] => {
    if (!isRecord(step)) return [step, step]
    const mail = step["do"] === "email"
    for (const [key, value] of Object.entries(step))
      if (
        !(mail && RECIPIENT_FIELDS.includes(key)) &&
        typeof value === "string" &&
        lookalike(value, people) !== undefined
      )
        throw inRoutine()
    if (!mail) return [step, step]
    const back = recipientsBack(step, people)
    const named = back.written.flatMap(({ people: to = [] }) => to)
    if (named.length === 0) return [step, step]
    filledIn.push(...named)
    unseen[place] = onlyByStandIn(back.written)
    for (const address of back.written.flatMap(namesIn))
      addresses.add(address.toLowerCase())
    const standIns = back.written.filter(({ parts }) => parts.length > 1)
    const stoodFor = new Map(
      standIns.map(({ raw }) => [raw, madeUp()] as const)
    )
    const probe = Object.fromEntries(
      Object.entries(step).map(([key, value]) => [
        key,
        RECIPIENT_FIELDS.includes(key) && Array.isArray(value)
          ? value.map((entry: unknown) => stoodFor.get(String(entry)) ?? entry)
          : value,
      ])
    )
    return [back.args, probe]
  }

  const name = label(args["name"])
  const when = timing(args["when"])
  const ends = timing(args["ends"])
  const steps = Array.isArray(args["steps"])
    ? (args["steps"] as readonly unknown[]).map(stepOf)
    : undefined
  const [real, probe] = [0, 1].map((i) => ({
    ...args,
    ...("name" in args ? { name: name[i] } : {}),
    ...("when" in args ? { when: when[i] } : {}),
    ...("ends" in args ? { ends: ends[i] } : {}),
    ...(steps === undefined ? {} : { steps: steps.map((step) => step[i]) }),
  })) as [Args, Args]
  return {
    args: real,
    probe,
    ...(filledIn.length === 0
      ? {}
      : {
          byStandIn: {
            wording: known(people).wording({
              // Its name makes it no other routine, but a stand-in in it does.
              name: String(args["name"]).match(WRITTEN) ?? [],
              when: args["when"],
              steps: args["steps"],
              ends: args["ends"] ?? null,
            }),
            addresses: [...addresses],
            unseen,
            filledIn: eachOnce(filledIn),
          },
        }),
  }
}

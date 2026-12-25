import {
  datesShown,
  plainView,
  searchWords,
  secretsOf,
  seeZone,
  summaryCap,
  validateGateAssistantLookFacts,
  validateGateAssistantLookTexts,
  viewItem,
  widest,
  wordsHeld,
} from "@eido/schemas"
import type {
  AccessDecision,
  AccessItem,
  GateAssistantLookFacts,
  GateAssistantLookTexts,
} from "@eido/schemas"
import { containsAddress } from "../address"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { decideItem } from "../decisions/places"
import { choiceInForce } from "../messages/scope"
import { sensitiveWords } from "../sensitivity"
import { cutToWords } from "./answers"
import {
  ArgumentError,
  onlyKeys,
  oneOf,
  optionalBoolean,
  optionalInteger,
  optionalText,
} from "./args"
import type { Args } from "./args"
import { datedFirst, datesIn, factsOf, HIDDEN } from "./shown"
import { NOT_FOR_YOU } from "./types"
import type { AssistantContext, ToolResult } from "./types"
import { WorkUnavailable } from "./work"
import type { WorkJob } from "./work"

// `look` (ADR 0023): the items of one area, each as far as the owner's rules let this party see it.
// Core first answers with facts and no content, a page at a time, without what the rules can never
// give the party. The gate decides on each item and asks for further pages until it has as many as
// were asked for, so an item the rules close leaves no gap where it was. A search is one job: core
// says which items hold the words in what the party is given of each, from what is judged and
// written already, and takes the same time over it whatever it left out. Last, the gate asks for only
// the parts it lets through, hides in them what the owner hides, and checks the length and the words
// again.

export const LOOK_AREAS = ["email", "texts", "money", "docs"] as const
export type LookArea = (typeof LOOK_AREAS)[number]
export type Fact = GateAssistantLookFacts["items"][number]
export type Text = GateAssistantLookTexts["items"][number]
/** Where core knows who waits for the owner's reply. */
const OWED_AREAS: readonly LookArea[] = ["email", "texts"]

export const LOOK_PER_HOUR = 60
export const LOOK_MOST = 20
const DEFAULT_LIMIT = 10
const DEFAULT_DAYS = 30
const MOST_DAYS = 365
const ABOUT_MAX = 200
/**
 * Items core is asked for at a time. It follows from the limit alone, so the time a first page takes
 * says nothing about what was left out of it.
 */
const PAGE = 30
const LARGE_PAGE = 50
/**
 * The newest items one call goes through, of those the party may be given something of, and how long
 * it asks for more of them.
 */
export const MOST_SCANNED = 300
const PAGING_MS = 12_000
/** One item's text, and all of an answer's, in characters. */
export const TEXT_MOST = 8_000
export const ANSWER_MOST = 60_000
/** The most items one `look_texts` job may name. */
export const TEXTS_PER_JOB = 20
/** Core answers each job in 8 s; all of a call's end under the relay's 60 s. */
export const FACTS_TIMEOUT_MS = 12_000
export const TEXTS_TIMEOUT_MS = 20_000
export const CALL_MS = 50_000

export const LOOK_INPUT_SCHEMA = {
  type: "object",
  properties: {
    area: { type: "string", enum: [...LOOK_AREAS] },
    about: {
      type: "string",
      minLength: 1,
      maxLength: ABOUT_MAX,
      description:
        "A few words on what to look for. An item is found by what you are given of it, never by something hidden from you",
    },
    days: {
      type: "integer",
      minimum: 1,
      maximum: MOST_DAYS,
      default: DEFAULT_DAYS,
      description:
        "How far back. Where the owner hides dates from you, it makes no difference",
    },
    owed: {
      type: "boolean",
      default: false,
      description:
        "Only what someone still waits for the owner's reply to. For email and texts",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: LOOK_MOST,
      default: DEFAULT_LIMIT,
    },
  },
  required: ["area"],
  additionalProperties: false,
}

export const UNAVAILABLE = "eido cannot answer this right now"

export type Decided = { fact: Fact; level: AccessDecision }
type Found = Decided & { words: number }

const PARTS = {
  who: "who",
  about: "about",
  summary: "summary",
  every: "every",
} as const

/** Asks core, for no longer than the job may take or the call has left. */
export type AskCore = (job: WorkJob, timeoutMs: number) => Promise<unknown>

export function askCore(context: AssistantContext): AskCore {
  const ends = context.now() + CALL_MS
  return async (job, timeoutMs) => {
    const left = Math.min(timeoutMs, ends - context.now())
    if (left <= 0) return undefined
    try {
      return await context.work?.ask(job, { timeoutMs: left })
    } catch (error) {
      if (error instanceof WorkUnavailable) return undefined
      throw error
    }
  }
}

export function decideFact(
  context: AssistantContext,
  area: LookArea,
  fact: Fact
): AccessDecision {
  return decideItem(context.access().layers, context.party, {
    area,
    id: fact.id,
    ...(fact.partOf === undefined ? {} : { partOf: fact.partOf }),
    facts: factsOf(fact),
    matches: fact.matches,
  })
}

/**
 * Whether the party may act on whoever the item is with. A step goes to a person, so a line has to
 * name them, or everyone. One for this item alone, or for a kind of sender, which only core can
 * tell here, holds a step back and never lets it go.
 */
export const mayAct = (
  context: AssistantContext,
  area: LookArea,
  fact: Fact
): boolean =>
  decideFact(context, area, fact).act > 0 &&
  decideItem(context.access().layers, context.party, {
    area,
    facts: { ...factsOf(fact), senderKinds: [] },
    matches: fact.matches,
  }).act > 0

/** An id core made from the text itself, and never one that names anybody. */
const PLAIN_ID = /^[0-9a-f]{64}$/

/** Whether the item is a text to one person that the rules let the party propose an answer to. */
const answerable = (
  context: AssistantContext,
  area: LookArea,
  fact: Fact
): boolean =>
  area === "texts" &&
  fact.addresses.length === 1 &&
  (fact.others ?? []).length === 0 &&
  PLAIN_ID.test(fact.id) &&
  mayAct(context, area, fact)

type Search = {
  area: LookArea
  owed: boolean
  days: number
  about: string | undefined
  /** Stops once this many were let through; without it, all are gone through. */
  enough: number | undefined
  page: number
}

/**
 * Whether a search may find an item by what the party is given of it. That something private or only
 * counted matched would be as much as saying what it is.
 */
const findable = (
  { sensitive, words }: Fact,
  { see, hide }: AccessDecision
): boolean =>
  words !== undefined &&
  seeZone(see) !== "count" &&
  !(sensitive && hide.includes("sensitive"))

/**
 * The items the party gets anything of, newest first, or for a search those that hold the most of its
 * words first; undefined when core did not answer.
 */
async function letThrough(
  context: AssistantContext,
  core: AskCore,
  { area, owed, days, about, enough, page }: Search
): Promise<Found[] | undefined> {
  const until = context.now() + PAGING_MS
  const seen = new Set<string>()
  const found: Found[] = []
  for (let skip = 0; ;) {
    const facts = validateGateAssistantLookFacts(
      await core(
        {
          kind: "look",
          area,
          ...(about === undefined ? {} : { about }),
          days,
          limit: page,
          ...(skip === 0 ? {} : { skip }),
          ...(owed ? { owed } : {}),
          party: context.party,
          layers: [...context.access().layers],
        },
        FACTS_TIMEOUT_MS
      )
    )
    if (!facts.ok) return skip === 0 ? undefined : found
    const { items, more } = facts.value
    for (const fact of items) {
      // An item that came in since the page before moves the others along.
      if (seen.has(fact.id)) continue
      seen.add(fact.id)
      const level = decideFact(context, area, fact)
      const { words = 0 } = fact
      if (level.see > 0 && (about === undefined || findable(fact, level)))
        found.push({ fact, level, words })
    }
    skip += items.length
    if (
      // A search has one page, which holds more than it gives.
      about !== undefined ||
      !more ||
      items.length === 0 ||
      skip >= MOST_SCANNED ||
      (enough !== undefined && found.length >= enough) ||
      context.now() >= until
    )
      return found
  }
}

/** What core read from the item itself, without what the model on the Mac wrote about it. */
function withoutModelText(area: LookArea, text: Text): Text {
  const { id, who, names, when, about, length } = text
  return {
    id,
    ...(who === undefined ? {} : { who }),
    ...(names === undefined ? {} : { names }),
    ...(when === undefined ? {} : { when }),
    // A text conversation has no subject, so its line is the model's.
    ...(about === undefined || area === "texts" ? {} : { about }),
    ...(text.text === undefined ? {} : { text: text.text }),
    ...(length === undefined ? {} : { length }),
  }
}

/** A second look for addresses, in the disguises `address.ts` knows, line by line. */
function withoutAddresses(text: string): string {
  const lines = text
    .split("\n")
    .map((line) => (containsAddress(line) ? HIDDEN : line))
    .join("\n")
  return containsAddress(lines) ? HIDDEN : lines
}

/** The words of a view that a search looks through: none of them stand for something hidden. */
const plainWords = (value: unknown): string =>
  typeof value === "string" ? value.replaceAll(HIDDEN, "\n") : ""

/**
 * One item as the party gets it. What the model wrote was hidden from as the rules were when it was
 * `asked`, so it is left out once they hide more. `answers` is what the item is an answer to.
 */
export function itemView(
  context: AssistantContext,
  { fact, level }: Decided,
  found: Text,
  words: readonly string[],
  {
    asked,
    area,
    given,
    answers = "",
  }: {
    asked: Pick<AccessDecision, "hide">
    area: LookArea
    given: readonly string[]
    answers?: string
  }
): Record<string, string | boolean> | undefined {
  const text = level.hide.every((hide) => asked.hide.includes(hide))
    ? found
    : withoutModelText(area, found)
  const item: AccessItem = {
    id: fact.id,
    names: text.names ?? [],
    sensitive: fact.sensitive,
    length: Math.min(fact.length, text.length ?? fact.length),
    ...(text.who === undefined ? {} : { who: text.who }),
    ...(Number.isFinite(Date.parse(text.when ?? ""))
      ? { when: text.when }
      : {}),
    ...(text.about === undefined ? {} : { about: text.about }),
    ...(answers === "" ? {} : { answers }),
    ...(text.text === undefined ? {} : { text: text.text }),
    ...(text.summary === undefined ? {} : { summary: text.summary }),
  }
  const view = viewItem(item, level, {
    ...sensitiveWords(context.policy.sensitivity),
    given,
  })
  if (view === undefined || view === "count") return undefined
  const plain = plainView(view)
  // An id can be a phone number or an address, and no tool takes one, but for a text the party may
  // answer: `propose_text` names who it goes to by the item, which says nothing of them.
  if (view.withheld === true || !answerable(context, area, fact))
    delete plain["id"]
  // Core shortens the longest texts to fit its answer, after it found the words in the whole.
  const short = text.text !== undefined && text.text.length < fact.length
  if (level.hide.includes("contact"))
    for (const [key, value] of Object.entries(plain))
      if (typeof value === "string") plain[key] = withoutAddresses(value)
  if (
    words.length > 0 &&
    (view.withheld === true ||
      (!short &&
        wordsHeld(words, {
          names: plainWords(plain["who"]),
          text: `${plainWords(plain["about"])}\n${plainWords(plain["text"])}`,
        }) === 0))
  )
    return undefined
  for (const [key, value] of Object.entries(plain))
    if (typeof value === "string" && value.length > TEXT_MOST) {
      plain[key] = cutToWords(value, TEXT_MOST)
      plain["cut"] = true
    }
  if (
    seeZone(level.see) === "summary" &&
    view.withheld !== true &&
    view.text === undefined
  )
    plain["summaryNotReady"] = true
  return plain
}

/** Every password one of these items gives away, for hiding it in all of them. */
export const passwordsIn = (
  texts: Iterable<Text & Pick<AccessItem, "answers">>
): string[] =>
  [...texts].flatMap(({ about = "", answers = "", text, summary }) =>
    secretsOf([
      { text: about },
      { text: text ?? summary ?? "", under: `${about}\n${answers}`.trim() },
    ])
  )

/**
 * What core reads of these items, only the parts the rules let through. `all` are those of the whole
 * answer, when that takes more than one job: a password one of them gives away is hidden in every one. Undefined when it gave no
 * answer, or started again meanwhile and does not know what it reported.
 */
export async function textsOf(
  core: AskCore,
  items: readonly Decided[],
  all: readonly Decided[] = items
): Promise<ReadonlyMap<string, Text> | undefined> {
  const own = new Set(items.map(({ fact }) => fact.id))
  const beside = all.flatMap(({ fact: { id, version } }) =>
    own.has(id) ? [] : [{ id, version }]
  )
  const texts = validateGateAssistantLookTexts(
    await core(
      {
        kind: "look_texts",
        items: items.map(({ fact, level }) => {
          const zone = seeZone(level.see)
          return {
            id: fact.id,
            version: fact.version,
            part:
              zone === "nothing" || zone === "count" ? PARTS.who : PARTS[zone],
            cap: summaryCap(level.see, fact.length),
            hide: [...level.hide],
          }
        }),
        ...(beside.length === 0 ? {} : { beside }),
      },
      TEXTS_TIMEOUT_MS
    )
  )
  return texts.ok && !texts.value.items.some(({ unknown }) => unknown === true)
    ? new Map(texts.value.items.map((text) => [text.id, text]))
    : undefined
}

/**
 * The item as the party gets it, decided again: the owner may have closed it while core was writing.
 * `given` are the passwords to hide in it, `words` those a search has to find in it.
 */
export function givenView(
  context: AssistantContext,
  area: LookArea,
  { fact, level: asked }: Decided,
  found: Text,
  given: readonly string[],
  words: readonly string[] = []
): Record<string, string | boolean> | undefined {
  const level = decideFact(context, area, fact)
  if (level.see <= 10) return undefined
  return itemView(context, { fact, level }, found, words, {
    asked,
    area,
    given,
  })
}

export async function look(
  args: Args,
  context: AssistantContext
): Promise<ToolResult> {
  onlyKeys(args, ["area", "about", "days", "limit", "owed"])
  const area = oneOf(args, "area", LOOK_AREAS, undefined)
  const about = optionalText(args, "about", {
    min: 1,
    max: ABOUT_MAX,
    pattern: /\S/,
    hint: "a few words",
  })
  const days = optionalInteger(args, "days", 1, MOST_DAYS) ?? DEFAULT_DAYS
  const limit = optionalInteger(args, "limit", 1, LOOK_MOST) ?? DEFAULT_LIMIT
  const owed = optionalBoolean(args, "owed") ?? false
  if (owed && !OWED_AREAS.includes(area))
    throw new ArgumentError(`owed is only for ${OWED_AREAS.join(" and ")}`)
  if (widest(context.access().layers, area, context.party).see === 0)
    return NOT_FOR_YOU
  const away: ToolResult = { outcome: "failed", message: UNAVAILABLE }
  // Which conversations are open, for texts.
  const choice = (): string | undefined =>
    area === "texts" ? choiceInForce(context.db) : ""
  const chosen = choice()
  if (chosen === undefined) return away
  const dates = datesIn(context, area)
  const words = searchWords(about)
  const core = askCore(context)
  const search = words.length > 0 ? about : undefined
  const matched = await letThrough(context, core, {
    area,
    owed,
    about: search,
    days: dates === "all" ? days : MOST_DAYS,
    // Its order says when an item without a date was, unless every one is without.
    enough: search !== undefined || dates === "some" ? undefined : limit + 1,
    page: search !== undefined || limit > DEFAULT_LIMIT ? LARGE_PAGE : PAGE,
  })
  if (matched === undefined) return away
  const waiting =
    dates === "some"
      ? datedFirst(
          matched,
          ({ level }) => datesShown(level),
          ({ fact }) => fact.id
        ).sort((a, b) => b.words - a.words)
      : matched

  let kept: {
    item: Decided
    view: Record<string, string | boolean>
  }[] = []
  let onlyCounted = 0
  let full = false
  // One that turns out not to be theirs, or gone, makes room for the next.
  while (!full && waiting.length > 0 && kept.length + onlyCounted < limit) {
    const batch = waiting.splice(0, limit - kept.length - onlyCounted)
    const readable = batch.filter(({ level }) => seeZone(level.see) !== "count")
    onlyCounted += batch.length - readable.length
    if (readable.length === 0) continue
    // All of the answer is read again in one job, and every view made anew: a password that any item
    // gives away is hidden in all of them, and only core has seen it.
    const answer = [...kept.map(({ item }) => item), ...readable]
    const texts = await textsOf(core, answer)
    if (texts === undefined) return away
    const given = passwordsIn(texts.values())
    kept = []
    let length = 0
    for (const item of answer) {
      const found = texts.get(item.fact.id)
      const view = found && givenView(context, area, item, found, given, words)
      if (view === undefined) continue
      length += JSON.stringify(view).length
      if (length > ANSWER_MOST) {
        full = true
        break
      }
      kept.push({ item, view })
    }
  }
  // What core read may be of a conversation the owner closed meanwhile.
  if (choice() !== chosen) return away
  const items = kept.map(({ view }) => view)
  append(context.db, {
    actor: "gate",
    action: `assistant.looked.${area}`,
    target: `items:${String(items.length + onlyCounted)}`,
    detailHash: payloadHash({
      party: context.party,
      area,
      items: items.length,
      onlyCounted,
    }),
  })
  return {
    outcome: "ok",
    value: {
      area,
      items,
      ...(onlyCounted > 0 ? { onlyCounted } : {}),
      ...(full || waiting.length > 0 ? { more: true } : {}),
    },
  }
}

import {
  plainView,
  searchWords,
  seeZone,
  summaryCap,
  validateGateAssistantLookFacts,
  validateGateAssistantLookFound,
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
import { onlyKeys, optionalInteger, oneOf, optionalText } from "./args"
import type { Args } from "./args"
import { datedFirst, datesIn, datesShown, factsOf, HIDDEN } from "./shown"
import { NOT_FOR_YOU } from "./types"
import type { AssistantContext, ToolResult } from "./types"
import { WorkUnavailable } from "./work"
import type { WorkJob } from "./work"

// `look` (ADR 0023): the items of one area, each as far as the owner's rules let this party see it.
// Core first answers with facts and no content, a page at a time. The gate decides on each item and
// asks for further pages until it has as many as were asked for, so an item the rules close leaves
// no gap where it was. For a search, core then says which of the rest hold the words in what the
// party is given of each. Last, the gate asks for only the parts it lets through, hides in them what
// the owner hides, and checks the length and the words again.

export const LOOK_AREAS = [
  "email",
  "texts",
  "money",
  "docs",
  "memories",
] as const
type LookArea = (typeof LOOK_AREAS)[number]
type Fact = GateAssistantLookFacts["items"][number]
type Text = GateAssistantLookTexts["items"][number]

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
/** The newest items one call goes through, and how long it asks for more of them. */
export const MOST_SCANNED = 300
const PAGING_MS = 12_000
/** Topics one job may name; two layers can hold more between them. */
const MOST_TOPICS = 300
/** One item's text, and all of an answer's, in characters. */
export const TEXT_MOST = 8_000
const ANSWER_MOST = 60_000
/** Core answers each job in 8 s; all of a call's end under the relay's 60 s. */
export const FACTS_TIMEOUT_MS = 12_000
export const FIND_TIMEOUT_MS = 10_000
export const TEXTS_TIMEOUT_MS = 20_000
const CALL_MS = 50_000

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
        "How far back. It makes no difference for memories, or where the owner hides dates from you",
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

const UNAVAILABLE = "eido cannot answer this right now"

type Decided = { fact: Fact; level: AccessDecision; words: number }

const PARTS = {
  who: "who",
  about: "about",
  summary: "summary",
  every: "every",
} as const

/** Asks core, for no longer than the job may take or the call has left. */
type AskCore = (job: WorkJob, timeoutMs: number) => Promise<unknown>

function askCore(context: AssistantContext): AskCore {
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

function decideFact(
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

type Search = {
  area: LookArea
  days: number
  about: string | undefined
  /** Whether to stop once this many were let through; without it, all are gone through. */
  enough: number | undefined
  page: number
}

/** The items the party gets anything of, newest first; undefined when core did not answer. */
async function letThrough(
  context: AssistantContext,
  core: AskCore,
  { area, days, about, enough, page }: Search
): Promise<Decided[] | undefined> {
  const topics = new Map(
    context
      .access()
      .layers.flatMap((layer) => layer.groups)
      .reverse()
      .filter((group) => group.kind === "topic" && group.areas.includes(area))
      .map(({ id, name, about }) => [id, { id, name, about }])
  )
  const until = context.now() + PAGING_MS
  const seen = new Set<string>()
  const found: Decided[] = []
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
          // An item no topic was judged for only closes, so leaving some out opens nothing.
          topics: [...topics.values()].slice(0, MOST_TOPICS),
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
      if (level.see > 0) found.push({ fact, level, words: 0 })
    }
    skip += items.length
    if (
      !more ||
      items.length === 0 ||
      skip >= MOST_SCANNED ||
      (enough !== undefined && found.length >= enough) ||
      context.now() >= until
    )
      return found
  }
}

/**
 * Those a search finds in what the party is given of them, the ones with the most of its words
 * first. That something private or only counted matched would be as much as saying what it is.
 */
async function holding(
  core: AskCore,
  about: string,
  found: readonly Decided[]
): Promise<Decided[] | undefined> {
  const asked = found.filter(
    ({ fact, level }) =>
      seeZone(level.see) !== "count" &&
      !(fact.sensitive && level.hide.includes("sensitive"))
  )
  const words = new Map<string, number>()
  for (let at = 0; at < asked.length; at += LARGE_PAGE) {
    const answer = validateGateAssistantLookFound(
      await core(
        {
          kind: "look_find",
          about,
          items: asked.slice(at, at + LARGE_PAGE).map(({ fact, level }) => ({
            id: fact.id,
            see: level.see,
            hide: [...level.hide],
          })),
        },
        FIND_TIMEOUT_MS
      )
    )
    if (!answer.ok) return undefined
    for (const item of answer.value.items) words.set(item.id, item.words)
  }
  return asked
    .flatMap((item): Decided[] => {
      const held = words.get(item.fact.id)
      return held === undefined ? [] : [{ ...item, words: held }]
    })
    .sort((a, b) => b.words - a.words)
}

/** What core read from the item itself, without what the model on the Mac wrote about it. */
function withoutModelText(area: LookArea, text: Text): Text {
  const { id, who, names, when, about, length } = text
  return {
    id,
    ...(who === undefined ? {} : { who }),
    ...(names === undefined ? {} : { names }),
    ...(when === undefined ? {} : { when }),
    // A text conversation and a memory have no subject, so their line is the model's.
    ...(about === undefined || area === "texts" || area === "memories"
      ? {}
      : { about }),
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
const findable = (value: unknown): string =>
  typeof value === "string" ? value.replaceAll(HIDDEN, "\n") : ""

function itemView(
  context: AssistantContext,
  { fact, level }: Pick<Decided, "fact" | "level">,
  text: Text,
  words: readonly string[]
): Record<string, string | boolean> | undefined {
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
    ...(text.text === undefined ? {} : { text: text.text }),
    ...(text.summary === undefined ? {} : { summary: text.summary }),
  }
  const view = viewItem(item, level, context.policy.sensitivity.terms)
  if (view === undefined || view === "count") return undefined
  const plain = plainView(view)
  // An id can be a phone number or an address, and no tool takes one from here.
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
          names: findable(plain["who"]),
          text: `${findable(plain["about"])}\n${findable(plain["text"])}`,
        }) === 0))
  )
    return undefined
  for (const [key, value] of Object.entries(plain))
    if (typeof value === "string" && value.length > TEXT_MOST) {
      plain[key] = value.slice(0, TEXT_MOST)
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

/** What core reads of these items, only the parts the rules let through. */
async function textsOf(
  core: AskCore,
  items: readonly Decided[]
): Promise<ReadonlyMap<string, Text> | undefined> {
  if (items.length === 0) return new Map()
  const texts = validateGateAssistantLookTexts(
    await core(
      {
        kind: "look_texts",
        items: items.map(({ fact, level }) => {
          const zone = seeZone(level.see)
          return {
            id: fact.id,
            part:
              zone === "nothing" || zone === "count" ? PARTS.who : PARTS[zone],
            cap: summaryCap(level.see, fact.length),
            hide: [...level.hide],
          }
        }),
      },
      TEXTS_TIMEOUT_MS
    )
  )
  return texts.ok
    ? new Map(texts.value.items.map((text) => [text.id, text]))
    : undefined
}

export async function look(
  args: Args,
  context: AssistantContext
): Promise<ToolResult> {
  onlyKeys(args, ["area", "about", "days", "limit"])
  const area = oneOf(args, "area", LOOK_AREAS, undefined)
  const about = optionalText(args, "about", {
    min: 1,
    max: ABOUT_MAX,
    pattern: /\S/,
    hint: "a few words",
  })
  const days = optionalInteger(args, "days", 1, MOST_DAYS) ?? DEFAULT_DAYS
  const limit = optionalInteger(args, "limit", 1, LOOK_MOST) ?? DEFAULT_LIMIT
  if (widest(context.access().layers, area, context.party).see === 0)
    return NOT_FOR_YOU
  const dates = datesIn(context, area)
  const words = searchWords(about)
  const core = askCore(context)
  const search = words.length > 0 ? about : undefined
  const newest = await letThrough(context, core, {
    area,
    about: search,
    days: dates === "all" ? days : MOST_DAYS,
    // Its order says when an item without a date was, unless every one is without.
    enough: search !== undefined || dates === "some" ? undefined : limit + 1,
    page: search !== undefined || limit > DEFAULT_LIMIT ? LARGE_PAGE : PAGE,
  })
  const matched =
    newest === undefined || search === undefined
      ? newest
      : await holding(core, search, newest)
  if (matched === undefined) return { outcome: "failed", message: UNAVAILABLE }
  const waiting =
    dates === "some"
      ? datedFirst(matched, ({ level }) => datesShown(level)).sort(
          (a, b) => b.words - a.words
        )
      : matched

  const items: Record<string, string | boolean>[] = []
  let onlyCounted = 0
  let length = 0
  let full = false
  // One that turns out not to be theirs, or gone, makes room for the next.
  while (!full && waiting.length > 0 && items.length + onlyCounted < limit) {
    const batch = waiting.splice(0, limit - items.length - onlyCounted)
    const readable = batch.filter(({ level }) => seeZone(level.see) !== "count")
    onlyCounted += batch.length - readable.length
    const texts = await textsOf(core, readable)
    if (texts === undefined) return { outcome: "failed", message: UNAVAILABLE }
    for (const { fact, level: asked } of readable) {
      const found = texts.get(fact.id)
      // Decided again: the owner may have closed it while core was writing.
      const level = decideFact(context, area, fact)
      if (found === undefined || level.see <= 10) continue
      // What the model wrote was hidden from as the rules were when it was asked.
      const text = level.hide.every((hide) => asked.hide.includes(hide))
        ? found
        : withoutModelText(area, found)
      const view = itemView(context, { fact, level }, text, words)
      if (view === undefined) continue
      length += JSON.stringify(view).length
      if (length > ANSWER_MOST) {
        full = true
        break
      }
      items.push(view)
    }
  }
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

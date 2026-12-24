import {
  AREA_WORDS,
  maskText,
  plainView,
  seeZone,
  summaryCap,
  validateGateAssistantLookFacts,
  validateGateAssistantLookTexts,
  viewItem,
  widest,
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
import { factsOf, HIDDEN } from "./shown"
import type { AssistantContext, ToolResult } from "./types"
import { WorkUnavailable } from "./work"
import type { WorkJob } from "./work"

// `look` (ADR 0023): the items of one area, each as far as the owner's rules let this party see it.
// Core first answers with facts and no content. The gate decides on each item, asks for only the
// parts it lets through, hides in them what the owner hides, and checks the length again. An item
// the rules close is dropped, and nothing in the answer says that one was.

export const LOOK_AREAS = ["email", "texts", "money", "docs"] as const
type LookArea = (typeof LOOK_AREAS)[number]
type Fact = GateAssistantLookFacts["items"][number]
type Text = GateAssistantLookTexts["items"][number]

export const LOOK_PER_HOUR = 60
export const LOOK_MOST = 20
const DEFAULT_LIMIT = 10
const DEFAULT_DAYS = 30
const ABOUT_MAX = 200
/** Items core is asked for beyond the limit, since the rules may close some. */
const SPARE = 3
/** Topics one job may name; two layers can hold more between them. */
const MOST_TOPICS = 300
/** One item's text, and all of an answer's, in characters. */
export const TEXT_MOST = 8_000
const ANSWER_MOST = 60_000
/** Under the relay's 60 s for a whole call. */
export const FACTS_TIMEOUT_MS = 20_000
export const TEXTS_TIMEOUT_MS = 30_000

export const LOOK_INPUT_SCHEMA = {
  type: "object",
  properties: {
    area: { type: "string", enum: [...LOOK_AREAS] },
    about: {
      type: "string",
      minLength: 1,
      maxLength: ABOUT_MAX,
      description:
        "A few words on what to look for. Items whose match would give away something hidden from you are left out",
    },
    days: { type: "integer", minimum: 1, maximum: 365, default: DEFAULT_DAYS },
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

type Decided = { fact: Fact; level: AccessDecision }

const PARTS = {
  who: "who",
  about: "about",
  summary: "summary",
  every: "every",
} as const

/** Asks core; undefined when it did not answer in time. */
export async function askCore(
  context: AssistantContext,
  job: WorkJob,
  timeoutMs: number
): Promise<unknown> {
  try {
    return await context.work?.ask(job, { timeoutMs })
  } catch (error) {
    if (error instanceof WorkUnavailable) return undefined
    throw error
  }
}

/** The topics core has to judge an item of an area for, as the signed rules define each. */
export function topicsOf(
  { access }: AssistantContext,
  area: LookArea
): { id: string; name: string; about: string }[] {
  const topics = new Map(
    access()
      .layers.flatMap((layer) => layer.groups)
      .reverse()
      .filter((group) => group.kind === "topic" && group.areas.includes(area))
      .map(({ id, name, about }) => [id, { id, name, about }])
  )
  // An item no topic was judged for only closes, so leaving some out opens nothing.
  return [...topics.values()].slice(0, MOST_TOPICS)
}

export function decideFact(
  context: AssistantContext,
  area: LookArea,
  fact: Fact
): AccessDecision {
  return decideItem(context.access().layers, context.party, {
    area,
    id: fact.id,
    facts: factsOf(fact.addresses, fact.senderKinds),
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
    facts: factsOf(fact.addresses, []),
    matches: fact.matches,
  }).act > 0

/**
 * Whether the words asked for would themselves tell what is hidden: an item that turns up for a
 * name, a number or a private subject is known to hold it.
 */
function tellsHidden(
  context: AssistantContext,
  about: string,
  level: AccessDecision,
  names: readonly string[],
  under: string
): boolean {
  return maskText(about, {
    hide: level.hide,
    names,
    under,
    terms: context.policy.sensitivity.terms,
  }).some((part) => "hidden" in part)
}

/**
 * Whether an item beyond the limit may be spoken of: that more match a word is as telling as an
 * item that does. Its names are not known here, so with people hidden any word could be one.
 */
const mayBeShown = (
  context: AssistantContext,
  about: string,
  { fact, level }: Decided
): boolean =>
  !level.hide.includes("people") &&
  !(fact.sensitive && level.hide.includes("sensitive")) &&
  !tellsHidden(context, about, level, [], "")

/** A second look for addresses, in the disguises `address.ts` knows, line by line. */
function withoutAddresses(text: string): string {
  const lines = text
    .split("\n")
    .map((line) => (containsAddress(line) ? HIDDEN : line))
    .join("\n")
  return containsAddress(lines) ? HIDDEN : lines
}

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
  PLAIN_ID.test(fact.id) &&
  mayAct(context, area, fact)

function itemView(
  context: AssistantContext,
  area: LookArea,
  { fact, level }: Decided,
  text: Text,
  about: string | undefined
): Record<string, string | boolean> | undefined {
  const names = [...(text.names ?? []), ...(text.who ?? "").split(/[<>"]/)]
  if (
    about !== undefined &&
    tellsHidden(context, about, level, names, text.about ?? "")
  )
    return undefined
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
  // That something private matched the words is as much as saying what it is.
  if (view.withheld === true && about !== undefined) return undefined
  const plain = plainView(view)
  // An id can be a phone number or an address, and no tool takes one, but for a text the party may
  // answer: `propose_text` names who it goes to by the item, which says nothing of them.
  if (view.withheld === true || !answerable(context, area, fact))
    delete plain["id"]
  for (const [key, value] of Object.entries(plain))
    if (typeof value === "string") {
      plain[key] = (
        level.hide.includes("contact") ? withoutAddresses(value) : value
      ).slice(0, TEXT_MOST)
      if (value.length > TEXT_MOST) plain["cut"] = true
    }
  if (
    seeZone(level.see) === "summary" &&
    view.withheld !== true &&
    view.text === undefined
  )
    plain["summaryNotReady"] = true
  return plain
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
  const days = optionalInteger(args, "days", 1, 365) ?? DEFAULT_DAYS
  const limit = optionalInteger(args, "limit", 1, LOOK_MOST) ?? DEFAULT_LIMIT
  const { layers } = context.access()
  if (widest(layers, area, context.party).see === 0)
    return {
      outcome: "refused",
      message: `the owner's rules do not open this to you: ${AREA_WORDS[area]}`,
    }
  const facts = validateGateAssistantLookFacts(
    await askCore(
      context,
      {
        kind: "look",
        area,
        ...(about === undefined ? {} : { about }),
        days,
        limit: Math.min(50, limit * SPARE),
        topics: topicsOf(context, area),
      },
      FACTS_TIMEOUT_MS
    )
  )
  if (!facts.ok) return { outcome: "failed", message: UNAVAILABLE }

  const seen = new Set<string>()
  const decided = facts.value.items.flatMap((fact): Decided[] => {
    if (seen.has(fact.id)) return []
    seen.add(fact.id)
    const level = decideFact(context, area, fact)
    // With words to match, even a count or a name would say what an item is about.
    const least = about === undefined ? 0 : 20
    return level.see > least ? [{ fact, level }] : []
  })
  const given = decided.slice(0, limit)
  const readable = given.filter(({ level }) => seeZone(level.see) !== "count")
  const texts =
    readable.length === 0
      ? undefined
      : validateGateAssistantLookTexts(
          await askCore(
            context,
            {
              kind: "look_texts",
              ...(about === undefined ? {} : { about }),
              items: readable.map(({ fact, level }) => {
                const zone = seeZone(level.see)
                return {
                  id: fact.id,
                  part:
                    zone === "nothing" || zone === "count"
                      ? PARTS.who
                      : PARTS[zone],
                  cap: summaryCap(level.see, fact.length),
                  hide: [...level.hide],
                }
              }),
            },
            TEXTS_TIMEOUT_MS
          )
        )
  if (texts !== undefined && !texts.ok)
    return { outcome: "failed", message: UNAVAILABLE }

  const items: Record<string, string | boolean>[] = []
  let length = 0
  let more = decided
    .slice(limit)
    .some((one) => about === undefined || mayBeShown(context, about, one))
  for (const { fact } of readable) {
    const text = texts?.value.items.find((entry) => entry.id === fact.id)
    // Decided again: the owner may have closed it while core was writing.
    const level = decideFact(context, area, fact)
    if (text === undefined || level.see <= 10) continue
    const view = itemView(context, area, { fact, level }, text, about)
    if (view === undefined) continue
    length += JSON.stringify(view).length
    if (length > ANSWER_MOST) {
      more = true
      break
    }
    items.push(view)
  }
  const onlyCounted = given.length - readable.length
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
      ...(more ? { more: true } : {}),
    },
  }
}

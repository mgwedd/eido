import {
  isModelParty,
  ACCESS_PARTIES,
  decide,
  groupsOf,
  heldTo,
  parseThing,
  seeZone,
  sensitiveText,
  summaryCap,
  widest,
} from "@eido/schemas"
import type {
  AccessArea,
  AccessDecision,
  AccessMatch,
  AccessTopicMatches,
  GateAccessInForce,
  GateAccessRules,
  SensitiveWords,
} from "@eido/schemas"
import { TOPIC_LINE, keptAs, summaryLength } from "./summary"
import type { SummaryReader, SummaryWanted } from "./summary"
import { SENSITIVE_TOPIC, matchesOf } from "./topics"
import type { AccessTopic, Sure } from "./topics"
import type { AccessUnit, PlacedUnit } from "./units"

// Reads the owner's access rules for one item (ADR 0023). `decide` from @eido/schemas is what
// decides; this only gathers what it asks for, and works out ahead of time which judgements could
// change its answer, so the model is asked for no more than that. The gate decides again on
// everything that leaves the Mac.

export type AccessLayers = readonly GateAccessRules[]

/** The owner's rules, and what makes a text sensitive to them. */
export interface AccessRules extends SensitiveWords {
  layers: AccessLayers
}

/** What makes a text sensitive to the owner, as the gate sends it. */
export const wordsOf = ({
  terms,
  patterns = [],
}: GateAccessInForce): SensitiveWords => ({
  terms: Object.fromEntries(
    terms.map(({ subject, words }) => [subject, words])
  ),
  flags: patterns,
})

/** Below this a reader gets at most a count, and nothing the model could judge matters. */
export const SHOWN_FROM = 11
/** From here a reader may be told what an item is about. */
const ABOUT_FROM = 21

type Placed = Pick<
  AccessUnit,
  "area" | "id" | "addresses" | "others" | "senderKinds" | "keptIn"
> & { within?: Pick<AccessUnit, "id"> }

/** The topics one answer to the gate has room for. An item that lacks one of the rest only closes. */
const MOST_TOPICS = 300

/** The topics the rules look for in an area. */
export function topicsIn(
  layers: AccessLayers,
  area: AccessArea
): AccessTopic[] {
  const found = new Map<string, AccessTopic>()
  for (const layer of layers)
    for (const { id, kind, name, about, areas } of layer.groups)
      if (kind === "topic" && areas.includes(area) && !found.has(id))
        found.set(id, { id, name, about })
  return [...found.values()].slice(0, MOST_TOPICS)
}

/** Whether who an item is from, or its title, names one of the owner's sensitive subjects. */
export const namesSensitive = (
  named: readonly (string | undefined)[],
  words: SensitiveWords
): boolean =>
  named.some((text) => text !== undefined && sensitiveText(text, words))

/** The same of an item that was read, with the mail an attachment came with. */
export const unitNamesSensitive = (
  {
    who,
    about,
    groupName,
    within,
  }: Pick<AccessUnit, "who" | "about" | "groupName" | "within">,
  words: SensitiveWords
): boolean =>
  namesSensitive([who, about, groupName], words) ||
  (within !== undefined && unitNamesSensitive(within, words))

/** Everyone outside the Mac the rules could give something to. */
export function readersIn(layers: AccessLayers): string[] {
  const inside = new Set(
    ACCESS_PARTIES.filter((party) => !party.reads).map((party) => party.id)
  )
  return [
    ...new Set([
      ...ACCESS_PARTIES.map((party) => party.id),
      ...layers.flatMap((layer) => layer.lines.map((line) => line.party)),
    ]),
  ].filter((party) => !inside.has(party))
}

/** The most anyone outside the Mac could get of anything in an area. */
const mostIn = (layers: AccessLayers, area: AccessArea): number =>
  Math.max(
    0,
    ...readersIn(layers).map((party) => widest(layers, area, party).see)
  )

/** Whether the rules give anyone outside the Mac anything at all in an area. */
export const opensArea = (layers: AccessLayers, area: AccessArea): boolean =>
  mostIn(layers, area) > 0

const groupsOn = (
  layers: AccessLayers,
  { area, addresses, others, senderKinds }: Placed,
  matches?: AccessTopicMatches
): AccessMatch[] =>
  groupsOf(
    layers,
    {
      // A phone number counts only where it is who a text is with, never in a mail's header.
      ...(area === "texts" ? { handles: addresses } : { addresses }),
      others,
      ...(senderKinds === undefined ? {} : { senderKinds }),
    },
    matches
  )

export const accessTo = (
  layers: AccessLayers,
  unit: Placed,
  matches: AccessTopicMatches,
  party: string
): AccessDecision =>
  heldTo(
    decide(
      layers,
      {
        area: unit.area,
        groups: groupsOn(layers, unit, matches),
        item: unit.id,
        ...(unit.within === undefined ? {} : { partOf: unit.within.id }),
      },
      party
    ),
    layers,
    { area: unit.area, party },
    unit.keptIn
  )

/** The topics that could change what a party gets of an item. */
interface Lined {
  /** Those with a line that can apply to it: on their own, or together with who it is from. */
  topics: AccessTopic[]
  /** The ids of those that a line joins with who it is from, and how many such senders there are. */
  joined: string[]
  senders: number
}

function linedTopics(layers: AccessLayers, unit: Placed, party: string): Lined {
  const on = new Set(groupsOn(layers, unit).map(({ id }) => id))
  const topics = topicsIn(layers, unit.area)
  const alone = new Set<string>()
  const joined = new Set<string>()
  const senders = new Set<string>()
  for (const layer of layers)
    for (const line of layer.lines) {
      const thing = line.party === party ? parseThing(line.thing) : undefined
      if (
        thing?.kind !== "group" ||
        (thing.area !== undefined && thing.area !== unit.area) ||
        !thing.ids.every((id) => on.has(id))
      )
        continue
      const topic = topics.find(({ id }) => thing.ids.includes(id))?.id
      if (topic === undefined) continue
      const sender = thing.ids.find((id) => id !== topic)
      if (sender === undefined) alone.add(topic)
      else {
        joined.add(topic)
        senders.add(sender)
      }
    }
  return {
    topics: topics.filter(({ id }) => alone.has(id) || joined.has(id)),
    joined: [...joined],
    senders: senders.size,
  }
}

/** Every choice of at most `most` of these. */
function choices(ids: readonly string[], most: number): string[][] {
  const [first, ...rest] = ids
  if (first === undefined || most === 0) return [[]]
  return [
    ...choices(rest, most),
    ...choices(rest, most - 1).map((some) => [first, ...some]),
  ]
}

/**
 * Every decision the judgements could still lead to at best. One topic for certain is enough to
 * tell what its own line gives. A line about a topic and a sender can also lift what a line about
 * the sender alone takes away, so an item from several senders with such lines can need a topic for
 * each. Any more topics only take away.
 */
function possible(
  layers: AccessLayers,
  unit: Placed,
  party: string,
  lined: Lined
): AccessDecision[] {
  const known = topicsIn(layers, unit.area)
  return choices(lined.joined, lined.senders).flatMap((some) =>
    [undefined, ...lined.topics.map(({ id }) => id)].map((one) =>
      accessTo(
        layers,
        unit,
        {
          topics: known.map(({ id }) => ({
            group: id,
            sure: id === one || some.includes(id) ? 100 : 0,
          })),
          unjudged: [],
        },
        party
      )
    )
  )
}

/**
 * What the model has to judge before anyone can be sure what this party gets of an item, or
 * undefined when it gets less than `least` whatever the model says.
 */
export function judgementsFor(
  layers: AccessLayers,
  unit: Placed,
  party: string,
  least: number
): AccessTopic[] | undefined {
  const lined = linedTopics(layers, unit, party)
  const open = possible(layers, unit, party, lined).filter(
    ({ see }) => see >= least
  )
  if (open.length === 0) return undefined
  return [
    ...(open.some(({ hide }) => hide.includes("sensitive"))
      ? [SENSITIVE_TOPIC]
      : []),
    ...lined.topics,
  ]
}

/** Whether the rules could give anyone more of an item than that it is there. */
export const opensItem = (layers: AccessLayers, unit: Placed): boolean =>
  readersIn(layers).some(
    (party) => judgementsFor(layers, unit, party, SHOWN_FROM) !== undefined
  )

/** An AI model has summaries of its own. */
const keptFor = (party: string): Pick<SummaryWanted, "bare"> =>
  isModelParty(party) ? { bare: true } : {}

/**
 * Who could be given a summary of an item, going by what `judged` says of its topics, and the topics
 * that are not judged and could still tell.
 */
export function summariesOpen(
  layers: AccessLayers,
  words: SensitiveWords,
  unit: PlacedUnit,
  judged: (topics: readonly AccessTopic[]) => ReadonlyMap<string, Sure>
): { to: SummaryReader[]; missing: AccessTopic[] } {
  const missing = new Map<string, AccessTopic>()
  const to = readersIn(layers).flatMap((party): SummaryReader[] => {
    const needed = judgementsFor(layers, unit, party, ABOUT_FROM)
    if (needed === undefined) return []
    const known = judged(needed)
    for (const topic of needed)
      if (!known.has(topic.id)) missing.set(topic.id, topic)
    const { matches, sensitive } = matchesOf(topicsIn(layers, unit.area), known)
    const { see, hide } = accessTo(layers, unit, matches, party)
    const secret = sensitive || namesSensitive(unit.named, words)
    return see < ABOUT_FROM || (secret && hide.includes("sensitive"))
      ? []
      : [{ hide, line: seeZone(see) === "about", ...keptFor(party) }]
  })
  return { to, missing: [...missing.values()] }
}

/** Names one summary of an item among the others. */
export const summaryKey = ({ length, own, ...from }: SummaryWanted): string =>
  `${String(length)} ${keptAs(from)}${own === undefined ? "" : " own"}`

/** What the model should have ready for one item: judgements, then a summary per reader. */
export interface Preparation {
  topics: AccessTopic[]
  /** The summary each reader would get, once the topics are judged. */
  summaries: (
    matches: AccessTopicMatches,
    sensitive: boolean
  ) => SummaryWanted[]
}

/** What to prepare of an item, or undefined when the rules open it to nobody. */
export function preparationFor(
  layers: AccessLayers,
  unit: Placed & Pick<AccessUnit, "length" | "about">
): Preparation | undefined {
  const topics = new Map<string, AccessTopic>()
  const readers: string[] = []
  for (const party of readersIn(layers)) {
    const needed = judgementsFor(layers, unit, party, SHOWN_FROM)
    if (needed === undefined) continue
    readers.push(party)
    for (const topic of needed) topics.set(topic.id, topic)
  }
  if (readers.length === 0) return undefined
  return {
    topics: [...topics.values()],
    summaries: (matches, sensitive) => {
      const wanted = new Map<string, SummaryWanted>()
      for (const party of readers) {
        const { see, hide } = accessTo(layers, unit, matches, party)
        if (sensitive && hide.includes("sensitive")) continue
        const zone = seeZone(see)
        // A transaction is one line already, written by code.
        if (unit.area === "money") continue
        const length =
          zone === "summary"
            ? summaryLength(summaryCap(see, unit.length))
            : zone === "about" && unit.about === undefined
              ? TOPIC_LINE
              : 0
        if (length === 0) continue
        const one: SummaryWanted = {
          length,
          hide,
          ...keptFor(party),
        }
        wanted.set(summaryKey(one), one)
      }
      return [...wanted.values()]
    },
  }
}

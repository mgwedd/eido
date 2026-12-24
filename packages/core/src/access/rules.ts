import {
  ACCESS_PARTIES,
  decide,
  groupThing,
  groupsOf,
  seeZone,
  summaryCap,
} from "@eido/schemas"
import type {
  AccessArea,
  AccessDecision,
  AccessTopicMatches,
  GateAccessRules,
  MaskOptions,
} from "@eido/schemas"
import { TOPIC_LINE, summaryLength } from "./summary"
import { SENSITIVE_TOPIC } from "./topics"
import type { AccessTopic } from "./topics"
import type { AccessUnit } from "./units"

// Reads the owner's access rules for one item (ADR 0023). `decide` from @eido/schemas is what
// decides; this only gathers what it asks for, and works out ahead of time which judgements could
// change its answer, so the model is asked for no more than that. The gate decides again on
// everything that leaves the Mac.

export type AccessLayers = readonly GateAccessRules[]

/** The owner's rules and words for sensitive subjects. */
export interface AccessRules {
  layers: AccessLayers
  terms: MaskOptions["terms"]
}

type Placed = Pick<AccessUnit, "area" | "id" | "addresses">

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
  return [...found.values()]
}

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

export const accessTo = (
  layers: AccessLayers,
  unit: Placed,
  matches: AccessTopicMatches,
  party: string
): AccessDecision =>
  decide(
    layers,
    {
      area: unit.area,
      groups: groupsOf(layers, unit.addresses, matches),
      item: unit.id,
    },
    party
  )

/** The topics with a line to this party: the only ones that can change what it gets. */
const linedTopics = (
  layers: AccessLayers,
  area: AccessArea,
  party: string
): AccessTopic[] =>
  topicsIn(layers, area).filter(({ id }) =>
    layers.some((layer) =>
      layer.lines.some(
        (line) => line.party === party && line.thing === groupThing(id)
      )
    )
  )

/**
 * Every decision the judgements could still lead to at best: the item in none of the topics, or in
 * one of them for certain. Being in more of them only takes away.
 */
function possible(
  layers: AccessLayers,
  unit: Placed,
  party: string
): AccessDecision[] {
  const topics = linedTopics(layers, unit.area, party)
  return [undefined, ...topics.map(({ id }) => id)].map((certain) =>
    accessTo(
      layers,
      unit,
      {
        topics: topicsIn(layers, unit.area).map(({ id }) => ({
          group: id,
          sure: id === certain ? 100 : 0,
        })),
        unjudged: [],
      },
      party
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
  const open = possible(layers, unit, party).filter(({ see }) => see >= least)
  if (open.length === 0) return undefined
  return [
    ...(open.some(({ hide }) => hide.includes("sensitive"))
      ? [SENSITIVE_TOPIC]
      : []),
    ...linedTopics(layers, unit.area, party),
  ]
}

/** What the model should have ready for one item: judgements, then a summary per reader. */
export interface Preparation {
  topics: AccessTopic[]
  /** The summary length a reader would get, once the topics are judged. */
  lengths: (matches: AccessTopicMatches, sensitive: boolean) => number[]
}

/** What to prepare of an item, or undefined when the rules open it to nobody. */
export function preparationFor(
  layers: AccessLayers,
  unit: Placed & Pick<AccessUnit, "length" | "about">
): Preparation | undefined {
  const topics = new Map<string, AccessTopic>()
  const readers: string[] = []
  for (const party of readersIn(layers)) {
    // Up to a count, a reader learns nothing the model could judge.
    const needed = judgementsFor(layers, unit, party, 11)
    if (needed === undefined) continue
    readers.push(party)
    for (const topic of needed) topics.set(topic.id, topic)
  }
  if (readers.length === 0) return undefined
  return {
    topics: [...topics.values()],
    lengths: (matches, sensitive) => {
      const lengths = new Set<number>()
      for (const party of readers) {
        const { see, hide } = accessTo(layers, unit, matches, party)
        if (sensitive && hide.includes("sensitive")) continue
        const zone = seeZone(see)
        // A transaction is one line already, written by code.
        if (unit.area === "money") continue
        if (zone === "about" && unit.about === undefined)
          lengths.add(TOPIC_LINE)
        if (zone === "summary")
          lengths.add(summaryLength(summaryCap(see, unit.length)))
      }
      return [...lengths].filter((length) => length > 0)
    },
  }
}

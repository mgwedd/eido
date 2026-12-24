import type {
  AccessArea,
  GateAccessGroup,
  GateAccessLine,
  GateAccessRules,
} from "../generated/types"
import { ACCESS_AREAS, ACCESS_HIDES, dialLevel, NO_ACCESS } from "./model"
import type { AccessAct, AccessLevel } from "./model"

// The one function that decides (ADR 0023). A place is one item, or a whole area; a party is who
// would receive or change it. The closest line wins: one item, then a person, company or topic,
// then the area, then the main dial. When two lines are equally close, the more private one does.

export type AccessMatch = {
  /** A group's id. */
  id: string
  /** How sure eido is, 0 to 100. A person or company matched by address is 100. */
  sure: number
}

export type AccessPlace = {
  area: AccessArea
  groups: readonly AccessMatch[]
  /** One item's id within its area, when the place is one item. */
  item?: string
}

export type AccessDecision = AccessLevel & {
  /** What set each half: `dial`, or the `thing` of a line. */
  readFrom: string
  actFrom: string
}

/** A topic is a guess. It takes a strong one to open something, and only a fair one to close it. */
export const TOPIC_OPENS = 70
export const TOPIC_CLOSES = 40

export const areaThing = (area: AccessArea): string => `area:${area}`
export const groupThing = (id: string): string => `group:${id}`
export const itemThing = (area: AccessArea, id: string): string =>
  `item:${area}:${id}`

type Reading = Pick<AccessLevel, "see" | "hide">

const reading = (line: GateAccessLine | undefined): Reading | undefined =>
  line?.see === undefined ? undefined : { see: line.see, hide: line.hide ?? [] }

/** Both, the more private of the two in every respect. */
export function joinReading(a: Reading, b: Reading): Reading {
  return {
    see: Math.min(a.see, b.see),
    hide: ACCESS_HIDES.filter(
      (hide) => a.hide.includes(hide) || b.hide.includes(hide)
    ),
  }
}

/** Whether `a` lets through no more than `b`. */
export function noWider(a: Reading, b: Reading): boolean {
  return (
    a.see === 0 ||
    (a.see <= b.see && b.hide.every((hide) => a.hide.includes(hide)))
  )
}

const lower = (a: AccessAct, b: AccessAct): AccessAct => (a < b ? a : b)

/** A topic counts only in the areas it names; a person or company that names none, everywhere. */
function applies(
  group: GateAccessGroup,
  area: AccessArea,
  sure: number
): boolean {
  const topic = group.kind === "topic"
  return (
    (group.areas.includes(area) || (!topic && group.areas.length === 0)) &&
    (!topic || sure >= TOPIC_CLOSES)
  )
}

function decideOne(
  rules: GateAccessRules,
  place: AccessPlace,
  party: string
): AccessDecision {
  const lineFor = (thing: string) =>
    rules.lines.find((line) => line.party === party && line.thing === thing)
  const start = dialLevel(rules.dial, place.area, party)
  let read: Reading = { see: start.see, hide: start.hide }
  let act = start.act
  let readFrom = "dial"
  let actFrom = "dial"

  const area = areaThing(place.area)
  const wide = lineFor(area)
  const wideRead = reading(wide)
  if (wideRead !== undefined) {
    read = wideRead
    readFrom = area
  }
  if (wide?.act !== undefined) {
    act = wide.act
    actFrom = area
  }

  const near = place.groups.flatMap(({ id, sure }) => {
    const group = rules.groups.find((candidate) => candidate.id === id)
    const line = lineFor(groupThing(id))
    return group === undefined ||
      line === undefined ||
      !applies(group, place.area, sure)
      ? []
      : [{ line, topic: group.kind === "topic", sure }]
  })
  // The lines that may replace what the area says, joined so the most private of them wins.
  let nearRead: Reading | undefined
  let nearReadFrom = readFrom
  for (const { line, topic, sure } of near) {
    const own = reading(line)
    if (own === undefined || (topic && sure < TOPIC_OPENS)) continue
    if (nearRead === undefined || own.see < nearRead.see)
      nearReadFrom = line.thing
    nearRead = nearRead === undefined ? own : joinReading(nearRead, own)
  }
  if (nearRead !== undefined) {
    read = nearRead
    readFrom = nearReadFrom
  }
  // A weaker guess can only take away.
  for (const { line, topic, sure } of near) {
    const own = reading(line)
    if (own === undefined || !topic || sure >= TOPIC_OPENS) continue
    if (own.see < read.see) readFrom = line.thing
    read = joinReading(read, own)
  }
  let nearAct: AccessAct | undefined
  for (const { line, topic } of near) {
    if (line.act === undefined || topic) continue
    if (nearAct === undefined || line.act < nearAct) {
      nearAct = line.act
      actFrom = line.thing
    }
  }
  if (nearAct !== undefined) act = nearAct
  // Whoever is judged may have written the words a topic is guessed from, so it never lets a
  // step go: it can only hold one back.
  for (const { line, topic } of near)
    if (topic && line.act !== undefined && line.act < act) {
      act = line.act
      actFrom = line.thing
    }

  if (place.item !== undefined) {
    const thing = itemThing(place.area, place.item)
    const line = lineFor(thing)
    const own = reading(line)
    if (own !== undefined) {
      read = own
      readFrom = thing
    }
    if (line?.act !== undefined) {
      act = line.act
      actFrom = thing
    }
  }
  return { ...read, act, readFrom, actFrom }
}

/**
 * Decides one place for one party. `layers` is what the owner last signed, then each change they
 * made since that only takes access away (those need no signature). Every layer has to allow it,
 * so no unsigned layer can ever let more through than the signed one. No layers is no access.
 */
export function decide(
  layers: readonly GateAccessRules[],
  place: AccessPlace,
  party: string
): AccessDecision {
  const [signed, ...since] = layers
  if (signed === undefined)
    return { ...NO_ACCESS, readFrom: "dial", actFrom: "dial" }
  let result = decideOne(signed, place, party)
  for (const layer of since) {
    const next = decideOne(layer, place, party)
    const read = joinReading(result, next)
    result = {
      ...read,
      act: lower(result.act, next.act),
      readFrom: noWider(result, next) ? result.readFrom : next.readFrom,
      actFrom: result.act <= next.act ? result.actFrom : next.actFrom,
    }
  }
  return result
}

/** The most a party gets anywhere in an area: what decides whether a tool is worth offering. */
export function widest(
  layers: readonly GateAccessRules[],
  area: AccessArea,
  party: string
): { see: number; act: AccessAct } {
  const places = [
    { area, groups: [] },
    ...groupPlaces(layers).filter((place) => place.area === area),
    ...itemPlaces(layers).filter((place) => place.area === area),
  ]
  let see = 0
  let act: AccessAct = 0
  for (const place of places) {
    const found = decide(layers, place, party)
    see = Math.max(see, found.see)
    if (found.act > act) act = found.act
  }
  return { see, act }
}

function groupPlaces(layers: readonly GateAccessRules[]): AccessPlace[] {
  const groups = new Map<string, Set<AccessArea>>()
  for (const layer of layers)
    for (const group of layer.groups) {
      const areas = groups.get(group.id) ?? new Set<AccessArea>()
      for (const area of group.kind === "topic" || group.areas.length > 0
        ? group.areas
        : ACCESS_AREAS)
        areas.add(area)
      groups.set(group.id, areas)
    }
  return [...groups].flatMap(([id, areas]) =>
    [...areas].map((area) => ({ area, groups: [{ id, sure: 100 }] }))
  )
}

function itemPlaces(layers: readonly GateAccessRules[]): AccessPlace[] {
  const things = new Set(
    layers.flatMap((layer) => layer.lines.map((line) => line.thing))
  )
  return [...things].flatMap((thing) => {
    const [kind, name, ...rest] = thing.split(":")
    const area = ACCESS_AREAS.find((candidate) => candidate === name)
    return kind === "item" && area !== undefined
      ? [{ area, groups: [], item: rest.join(":") }]
      : []
  })
}

export type AccessChange = {
  party: string
  /** `area:`, `group:` or `item:` thing the change shows on. */
  thing: string
  area: AccessArea
  before: AccessDecision
  after: AccessDecision
  /** Whether it lets more through, or lets the party do more. */
  wider: boolean
}

const sameLevel = (a: AccessLevel, b: AccessLevel): boolean =>
  a.see === b.see &&
  a.act === b.act &&
  (a.see === 0 || (noWider(a, b) && noWider(b, a)))

type Place = { thing: string; place: AccessPlace }

/** Whether a group means something else after the change, so other items may fall in or out. */
function redefined(
  before: readonly GateAccessRules[],
  after: readonly GateAccessRules[]
): Set<string> {
  const meaning = (group: GateAccessGroup) =>
    JSON.stringify([
      group.kind,
      [...group.match].sort(),
      group.kind === "topic" ? [group.name, group.about] : [],
    ])
  const old = new Map<string, Set<string>>()
  for (const layer of before)
    for (const group of layer.groups)
      old.set(group.id, (old.get(group.id) ?? new Set()).add(meaning(group)))
  return new Set(
    after.flatMap((layer) =>
      layer.groups.flatMap((group) => {
        const was = old.get(group.id)
        return was !== undefined && !(was.size === 1 && was.has(meaning(group)))
          ? [group.id]
          : []
      })
    )
  )
}

/**
 * What changing the rules changes, for every party, in every area and for every group and item.
 * An item can be in two groups, so a line taken away is also tried beside every other group's
 * line: what it held back there has to show as wider too.
 */
export function accessChanges(
  before: readonly GateAccessRules[],
  after: readonly GateAccessRules[],
  parties: readonly string[]
): AccessChange[] {
  const both = [...before, ...after]
  const groups = groupPlaces(both)
  const single: Place[] = [
    ...groups.map((place) => ({
      thing: groupThing(place.groups[0]?.id ?? ""),
      place,
    })),
    ...itemPlaces(both).map((place) => ({
      thing: itemThing(place.area, place.item ?? ""),
      place,
    })),
  ]
  const lines = (layers: readonly GateAccessRules[], party: string) => {
    const found = new Map<string, string>()
    for (const layer of layers)
      for (const { thing, see, hide, act } of layer.lines.filter(
        (line) => line.party === party
      ))
        found.set(
          thing,
          `${found.get(thing) ?? ""} ${JSON.stringify([see, hide, act])}`
        )
    return found
  }
  const areasOf = (layers: readonly GateAccessRules[], id: string) =>
    JSON.stringify(
      layers.map(
        (layer) => layer.groups.find((group) => group.id === id)?.areas
      )
    )
  const meant = redefined(before, after)

  return parties.flatMap((party) => {
    const was = lines(before, party)
    const is = lines(after, party)
    const changed = (thing: string) =>
      was.get(thing) !== is.get(thing) ||
      (thing.startsWith("group:") &&
        areasOf(before, thing.slice(6)) !== areasOf(after, thing.slice(6)))
    const drawn = groups.filter(({ groups: [group] }) => {
      const thing = groupThing(group?.id ?? "")
      return was.has(thing) || is.has(thing)
    })
    const found: AccessChange[] = []
    const add = (thing: string, place: AccessPlace, plain?: AccessChange) => {
      const from = decide(before, place, party)
      const to = decide(after, place, party)
      const change: AccessChange = {
        party,
        thing,
        area: place.area,
        before: from,
        after: to,
        wider: !noWider(to, from) || to.act > from.act,
      }
      if (sameLevel(from, to)) return change
      // A group or item that only follows its area is already told by the area.
      if (
        plain !== undefined &&
        sameLevel(plain.before, from) &&
        sameLevel(plain.after, to)
      )
        return change
      const same = found.find(
        (other) => other.thing === thing && other.area === place.area
      )
      if (same === undefined) found.push(change)
      else if (change.wider && !same.wider) Object.assign(same, change)
      return change
    }
    const plain = new Map(
      ACCESS_AREAS.map((area) => [
        area,
        add(areaThing(area), { area, groups: [] }),
      ])
    )
    for (const { thing, place } of single) {
      add(thing, place, plain.get(place.area))
      if (!changed(thing)) continue
      for (const other of drawn)
        if (
          other.area === place.area &&
          other.groups[0]?.id !== place.groups[0]?.id
        )
          add(thing, { ...place, groups: [...place.groups, ...other.groups] })
    }
    for (const id of meant) {
      const thing = groupThing(id)
      if (!was.has(thing) && !is.has(thing)) continue
      for (const { place } of single.filter((one) => one.thing === thing)) {
        const level = decide(after, place, party)
        found.push({
          party,
          thing,
          area: place.area,
          before: decide(before, place, party),
          after: level,
          wider: true,
        })
      }
    }
    return found
  })
}

/** Whether new rules let any party get or do more anywhere. They then need the owner's passkey. */
export function opensAccess(
  before: readonly GateAccessRules[],
  after: readonly GateAccessRules[],
  parties: readonly string[]
): boolean {
  return accessChanges(before, after, parties).some((change) => change.wider)
}

/** What is wrong with a rules document that its schema cannot say, or undefined. */
export function accessRulesProblem(rules: GateAccessRules): string | undefined {
  const ids = rules.groups.map((group) => group.id)
  if (new Set(ids).size !== ids.length) return "a group is listed twice"
  for (const group of rules.groups) {
    if (group.kind === "topic" && group.areas.length === 0)
      return `${group.name} is a topic with no area to look in`
    if (group.kind !== "topic" && group.match.length === 0)
      return `${group.name} has no address to match`
  }
  const seen = new Set<string>()
  for (const line of rules.lines) {
    const key = `${line.party} ${line.thing}`
    if (seen.has(key)) return "two lines join the same two things"
    seen.add(key)
    if ((line.see === undefined) !== (line.hide === undefined))
      return "a line sets how much gets through without what is hidden"
    if (line.see === undefined && line.act === undefined)
      return "a line sets nothing"
    const [kind, name] = line.thing.split(":")
    if (kind === "group" && !ids.includes(line.thing.slice("group:".length)))
      return "a line starts at a group that is not there"
    if (kind !== "group" && !ACCESS_AREAS.some((area) => area === name))
      return "a line starts at an area eido does not have"
  }
  return undefined
}

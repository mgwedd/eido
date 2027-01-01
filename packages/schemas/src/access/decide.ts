import type {
  AccessArea,
  AccessWhen,
  GateAccessGroup,
  GateAccessLine,
  GateAccessRules,
} from "../generated/types"
import {
  ACCESS_AREAS,
  ACCESS_HIDES,
  ACCESS_PARTIES,
  dialLevel,
  isModelParty,
  NO_ACCESS,
  SENDER_KINDS,
} from "./model"
import type { AccessAct, AccessLevel } from "./model"
import { isProviderEntry, lacksCountryCode } from "./groups"
import type { AccessMatch } from "./groups"
import { newlyListed } from "./people"

// The one function that decides (ADR 0023). A place is one item, or a whole area; a party is who
// would receive or change it. A line is a sentence with blanks: who gets how much, of which area,
// about which topic, from whom. A blank left empty means any. The closer line wins: one that fills
// a blank the other leaves empty, or names someone where the other names a kind of sender. When
// neither is closer, the more private one does.

export type AccessPlace = {
  area: AccessArea
  groups: readonly AccessMatch[]
  /** One item's id within its area, when the place is one item. */
  item?: string
  /**
   * The id of the item this one is a part of, as an attachment is of its mail. It gets no more than
   * a part of that item would.
   */
  partOf?: string
  /** The conversation a mail answers, by the email that opened it, once eido is sure that it does. */
  conversation?: string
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
export const itemThing = (area: AccessArea, id: string): string =>
  `item:${area}:${id}`

/**
 * The replies to one email the owner approved (ADR 0026), by that email's id. Closer than its area,
 * and neither closer nor wider than a person, a kind of sender or a topic, so there the more private
 * one wins. The gate draws it from the signed email. It is never stored with the owner's rules, whose
 * schema does not take it.
 */
export const conversationThing = (id: string): string => `conversation:${id}`

/** A group on its own, in one area, or a topic together with who it is from. */
export function groupThing(
  id: string,
  rest: { area?: AccessArea; from?: string } = {}
): string {
  const area = rest.area === undefined ? "" : `${rest.area}/`
  return `group:${area}${id}${rest.from === undefined ? "" : `+${rest.from}`}`
}

/**
 * The id of an item whichever part of it another id names: each occurrence of a repeating event has
 * that of the event, which it had before it was made to repeat, with when the occurrence starts.
 */
export const wholeId = (area: AccessArea, id: string): string =>
  (area === "calendar"
    ? /^recurrence:(.+):\d{4}-\d{2}-\d{2}T/.exec(id)?.[1]
    : undefined) ?? id

/** Whether two ids are of one item, or of occurrences of one repeating event. */
export const sameItem = (area: AccessArea, a: string, b: string): boolean =>
  a === b || wholeId(area, a) === wholeId(area, b)

export type AccessThing =
  | { kind: "area"; area: AccessArea }
  | { kind: "item"; area: AccessArea; id: string }
  | { kind: "conversation"; area: "email"; id: string }
  | { kind: "group"; area?: AccessArea; ids: string[] }

const areaNamed = (name: string | undefined) =>
  ACCESS_AREAS.find((area) => area === name)

/** Reads a line's `thing`; undefined when it names an area eido does not have. */
export function parseThing(thing: string): AccessThing | undefined {
  const at = thing.indexOf(":")
  const kind = thing.slice(0, at)
  const rest = thing.slice(at + 1)
  if (kind === "area") {
    const area = areaNamed(rest)
    return area === undefined ? undefined : { kind, area }
  }
  if (kind === "item") {
    const cut = rest.indexOf(":")
    const area = areaNamed(rest.slice(0, cut))
    return area === undefined || cut < 0
      ? undefined
      : { kind, area, id: rest.slice(cut + 1) }
  }
  if (kind === "conversation") return { kind, area: "email", id: rest }
  if (kind !== "group") return undefined
  const slash = rest.indexOf("/")
  const ids = rest.slice(slash + 1).split("+")
  if (slash < 0) return { kind, ids }
  const area = areaNamed(rest.slice(0, slash))
  return area === undefined ? undefined : { kind, area, ids }
}

type Reading = Pick<AccessLevel, "see" | "hide" | "when">

const whenOf = ({ when = "fails" }: Reading): AccessWhen => when
/**
 * How often the model is asked, seldom first. In a conversation that is under way, one that goes
 * first is asked after the Mac, and one in its place is asked every time.
 */
const ASKED: Readonly<Record<AccessWhen, number>> = {
  fails: 0,
  first: 1,
  only: 2,
}
const asked = (one: Reading): number => ASKED[whenOf(one)]

const readingOf = ({ see, hide, when }: Reading): Reading => ({
  see,
  hide,
  ...(when === undefined ? {} : { when }),
})

const reading = (line: GateAccessLine): Reading | undefined =>
  line.see === undefined
    ? undefined
    : readingOf({ ...line, see: line.see, hide: line.hide ?? [] })

/** Both, the more private of the two in every respect. */
export function joinReading(a: Reading, b: Reading): Reading {
  const { when } = asked(a) < asked(b) ? a : b
  return {
    see: Math.min(a.see, b.see),
    hide: ACCESS_HIDES.filter(
      (hide) => a.hide.includes(hide) || b.hide.includes(hide)
    ),
    ...(when === undefined ? {} : { when }),
  }
}

/** Whether `a` lets through no more than `b`. */
export function noWider(a: Reading, b: Reading): boolean {
  return (
    a.see === 0 ||
    (a.see <= b.see &&
      b.hide.every((hide) => a.hide.includes(hide)) &&
      asked(a) <= asked(b))
  )
}

const lower = (a: AccessAct, b: AccessAct): AccessAct => (a < b ? a : b)

/** A line of one party as it stands in one area. */
type Drawn = {
  line: GateAccessLine
  item?: string
  conversation?: string
  /** The line names this area itself, rather than counting in every one. */
  own: boolean
  topic?: string
  who?: string
  /** `who` is a kind of sender rather than someone. */
  kind: boolean
  /**
   * Only takes access away, whatever it says: anyone can put themselves in it, or items of this
   * area name nobody.
   */
  closes: boolean
}

const senderOpens = (group: Pick<GateAccessGroup, "kind" | "match">): boolean =>
  group.kind !== "sender" ||
  SENDER_KINDS.some((kind) => kind.opens && group.match.includes(kind.id))

/** The areas whose items say who they are from. */
const FROM_SOMEONE: readonly AccessArea[] = ["email", "texts"]
/** Where a change of the list of real names is told: the first area where people are found. */
const LISTED_IN: AccessArea = "email"

/**
 * The areas a group does something in. An event, a to-do, a payment or a file names nobody, so a
 * person or a company is only ever found in email and texts. An event with guests may be anyone's,
 * so there a kind of sender that closes counts too.
 */
export function groupAreas(
  group: Pick<GateAccessGroup, "kind" | "match" | "areas">
): AccessArea[] {
  if (group.kind === "topic")
    return ACCESS_AREAS.filter((area) => group.areas.includes(area))
  return ACCESS_AREAS.filter(
    (area) =>
      (group.areas.length === 0 || group.areas.includes(area)) &&
      (FROM_SOMEONE.includes(area) ||
        (area === "calendar" && !senderOpens(group)))
  )
}

/**
 * Whether a line about a group is read in an area at all. One about a person, a company or a kind
 * of sender is read everywhere its group names, so that rules stored before `groupAreas` still
 * close what they closed; where the group does nothing it can only close (`drawnIn`).
 */
const countsIn = (group: GateAccessGroup, area: AccessArea): boolean =>
  group.areas.includes(area) ||
  (group.kind !== "topic" && group.areas.length === 0)

function drawnIn(
  rules: GateAccessRules,
  area: AccessArea,
  party: string
): Drawn[] {
  const known = new Map(rules.groups.map((group) => [group.id, group]))
  return rules.lines.flatMap((line): Drawn[] => {
    if (line.party !== party) return []
    const thing = parseThing(line.thing)
    if (thing === undefined) return []
    const base = { line, own: true, kind: false, closes: false }
    if (thing.kind === "area") return thing.area === area ? [base] : []
    if (thing.kind === "item")
      return thing.area === area ? [{ ...base, item: thing.id }] : []
    if (thing.kind === "conversation")
      return thing.area === area ? [{ ...base, conversation: thing.id }] : []
    if (thing.area !== undefined && thing.area !== area) return []
    const groups = thing.ids.map((id) => known.get(id))
    const drawn: Drawn = { ...base, own: thing.area !== undefined }
    for (const group of groups) {
      if (group === undefined || !countsIn(group, area)) return []
      if (group.kind === "topic") drawn.topic = group.id
      else {
        drawn.who = group.id
        drawn.kind = group.kind === "sender"
        drawn.closes = !senderOpens(group) || !FROM_SOMEONE.includes(area)
      }
    }
    return [drawn]
  })
}

/** Whether `a` is closer than `b`: the same or more in every blank, and more in one. */
function closer(a: Drawn, b: Drawn): boolean {
  if (a.item !== undefined || b.item !== undefined)
    return a.item !== undefined && b.item === undefined
  if (b.conversation !== undefined && a.conversation !== b.conversation)
    return false
  if (b.topic !== undefined && a.topic !== b.topic) return false
  const named = b.kind && a.who !== undefined && !a.kind
  if (b.who !== undefined && a.who !== b.who && !named) return false
  if (
    a.topic === b.topic &&
    a.who === b.who &&
    a.conversation === b.conversation
  )
    return a.own && !b.own
  return true
}

type Matched = { drawn: Drawn; strong: boolean }

/** The matched lines nothing closer overrides. */
const closest = (lines: readonly Drawn[]): Drawn[] =>
  lines.filter((line) => !lines.some((other) => closer(other, line)))

function matched(lines: readonly Drawn[], place: AccessPlace): Matched[] {
  // Rules can hold hundreds of lines, and this runs for each place while the owner drags a dial.
  const sure = (id: string | undefined): number => {
    if (id === undefined) return 100
    let most = -1
    for (const group of place.groups)
      if (group.id === id && group.sure > most) most = group.sure
    return most
  }
  const found: Matched[] = []
  for (const drawn of lines) {
    if (drawn.item !== undefined && drawn.item !== place.item) continue
    if (
      drawn.conversation !== undefined &&
      drawn.conversation !== place.conversation
    )
      continue
    const how = Math.min(sure(drawn.topic), sure(drawn.who))
    if (how >= TOPIC_CLOSES)
      found.push({ drawn, strong: how >= TOPIC_OPENS && !drawn.closes })
  }
  return found
}

/** One layer's rules for one party in one area, ready to decide many places. */
type Prepared = { start: AccessLevel; lines: Drawn[] }

const prepareOne = (
  rules: GateAccessRules,
  area: AccessArea,
  party: string
): Prepared => ({
  start: dialLevel(rules, area, party),
  lines: drawnIn(rules, area, party),
})

const prepare = (
  layers: readonly GateAccessRules[],
  area: AccessArea,
  party: string
): Prepared[] => layers.map((rules) => prepareOne(rules, area, party))

/**
 * The same rules for each of many places, with only the lines that can bear on it. The owner's
 * screen compares every place while they drag a dial, and most of hundreds of lines are about
 * someone else.
 */
function nearby(
  layers: readonly Prepared[],
  area: AccessArea
): (place: AccessPlace) => Prepared[] {
  const single = (id: string) => itemThing(area, wholeId(area, id))
  const sorted = layers.map(({ start, lines }) => {
    const by = new Map<string, Drawn[]>()
    for (const line of lines) {
      const key =
        line.item === undefined
          ? (line.topic ?? line.who ?? "")
          : single(line.item)
      const found = by.get(key)
      if (found === undefined) by.set(key, [line])
      else found.push(line)
    }
    return { start, by }
  })
  return (place) => {
    const keys = [
      "",
      ...place.groups.map((group) => group.id),
      ...(place.item === undefined ? [] : [single(place.item)]),
    ]
    return sorted.map(({ start, by }) => ({
      start,
      lines: keys.flatMap((key) => by.get(key) ?? []),
    }))
  }
}

/**
 * The lines about other occurrences of the repeating event a place is one of, and about the event
 * from before it repeated. What takes one away takes away all of them, since each says what the
 * others are.
 */
const ofSeries = (lines: readonly Drawn[], { area, item }: AccessPlace) =>
  item === undefined
    ? []
    : lines.filter(
        (line) =>
          line.item !== undefined &&
          line.item !== item &&
          sameItem(area, line.item, item)
      )

function decideOne({ start, lines }: Prepared, place: AccessPlace) {
  const found = matched(lines, place)
  const item = found.find(({ drawn }) => drawn.item !== undefined)?.drawn.line
  const others = found.filter(({ drawn }) => drawn.item === undefined)

  let read = readingOf(start)
  let readFrom = "dial"
  const says = (list: readonly Matched[]) =>
    list.filter(({ drawn }) => drawn.line.see !== undefined)
  const strong = closest(
    says(others)
      .filter((one) => one.strong)
      .map((one) => one.drawn)
  )
  const held = (weak: Drawn, by: readonly Drawn[]) =>
    !by.some((line) => closer(line, weak))
  strong.forEach(({ line }, index) => {
    const own = reading(line)
    if (own === undefined) return
    if (index === 0 || own.see < read.see) readFrom = line.thing
    read = index === 0 ? own : joinReading(read, own)
  })
  // A weaker guess, or a kind of sender anyone can be, can only take away.
  for (const { drawn } of says(others).filter(
    (one) => !one.strong && held(one.drawn, strong)
  )) {
    const own = reading(drawn.line)
    if (own === undefined) continue
    if (own.see < read.see) readFrom = drawn.line.thing
    read = joinReading(read, own)
  }

  let act = start.act
  let actFrom = "dial"
  const acts = others.filter(({ drawn }) => drawn.line.act !== undefined)
  // Whoever is judged may have written the words a topic is guessed from, so a topic never lets a
  // step go: it can only hold one back.
  const lets = closest(
    acts
      .filter((one) => one.strong && one.drawn.topic === undefined)
      .map((one) => one.drawn)
  )
  lets.forEach(({ line }, index) => {
    if (line.act === undefined || (index > 0 && line.act >= act)) return
    act = line.act
    actFrom = line.thing
  })
  for (const { drawn, strong: sure } of acts)
    if (
      (!sure || drawn.topic !== undefined) &&
      held(drawn, lets) &&
      drawn.line.act !== undefined &&
      drawn.line.act < act
    ) {
      act = drawn.line.act
      actFrom = drawn.line.thing
    }

  if (item !== undefined) {
    const own = reading(item)
    if (own !== undefined) {
      read = own
      readFrom = item.thing
    }
    if (item.act !== undefined) {
      act = item.act
      actFrom = item.thing
    }
  }
  for (const { line } of ofSeries(lines, place)) {
    const own = reading(line)
    if (own !== undefined) {
      if (own.see < read.see) readFrom = line.thing
      read = joinReading(read, own)
    }
    if (line.act !== undefined && line.act < act) {
      act = line.act
      actFrom = line.thing
    }
  }
  return { ...read, act, readFrom, actFrom }
}

/** Both decisions, the more private of the two in every respect. */
const joinDecisions = (
  a: AccessDecision,
  b: AccessDecision
): AccessDecision => ({
  ...joinReading(a, b),
  act: lower(a.act, b.act),
  readFrom: noWider(a, b) ? a.readFrom : b.readFrom,
  actFrom: a.act <= b.act ? a.actFrom : b.actFrom,
})

function decideAll(
  prepared: readonly Prepared[],
  { partOf, ...place }: AccessPlace
): AccessDecision {
  const [first, ...rest] = prepared.flatMap((layer) => [
    decideOne(layer, place),
    ...(partOf === undefined
      ? []
      : [decideOne(layer, { ...place, item: partOf })]),
  ])
  return first === undefined
    ? { ...NO_ACCESS, readFrom: "dial", actFrom: "dial" }
    : rest.reduce(joinDecisions, first)
}

/**
 * Decides one place for one party. `layers` is what the owner last signed, then what they closed
 * since (that needs no signature). Every layer has to allow it, so no unsigned layer can ever let
 * more through than the signed one. No layers is no access.
 */
export function decide(
  layers: readonly GateAccessRules[],
  place: AccessPlace,
  party: string
): AccessDecision {
  return decideAll(prepare(layers, place.area, party), place)
}

/** The areas whose items are kept in something with rules of its own: a project, a list, a calendar. */
const KEPT_AREAS: readonly AccessArea[] = ["calendar", "todos"]

/** A party's lines that are each about one single item in an area: about these, or about any. */
export const itemLines = (
  layers: readonly GateAccessRules[],
  { area, party }: { area: AccessArea; party: string },
  ids?: readonly string[]
): { line: GateAccessLine; id: string }[] =>
  layers.flatMap(({ lines }) =>
    lines.flatMap((line) => {
      const thing = line.party === party ? parseThing(line.thing) : undefined
      return thing?.kind === "item" &&
        thing.area === area &&
        ids?.includes(thing.id) !== false
        ? [{ line, id: thing.id }]
        : []
    })
  )

/**
 * What a party gets of an item once what the item is kept in counts too: the more private of what
 * the rules say of it and what a line says of any of those. A line that opens a project opens
 * nothing in it by itself. Where nobody knows what an item is kept in (`keptIn` is left out), every
 * line about a single item there may be about that.
 */
export function heldTo<Level extends Reading>(
  level: Level,
  layers: readonly GateAccessRules[],
  place: { area: AccessArea; party: string },
  keptIn?: readonly string[]
): Level {
  if (!KEPT_AREAS.includes(place.area)) return level
  return itemLines(layers, place, keptIn).reduce((least, { line }) => {
    const own = reading(line)
    if (own === undefined) return least
    const { when, ...joined } = joinReading(least, own)
    const kept = { ...least, ...joined }
    // Left out it means that the model is asked last, so one that is there must not stay.
    if (when === undefined) delete kept.when
    else kept.when = when
    return kept
  }, level)
}

/** The areas a line about each group is read in, in any of the layers. */
function areasById(
  layers: readonly GateAccessRules[]
): Map<string, Set<AccessArea>> {
  const found = new Map<string, Set<AccessArea>>()
  for (const group of layers.flatMap((layer) => layer.groups)) {
    const areas = found.get(group.id) ?? new Set<AccessArea>()
    for (const area of ACCESS_AREAS) if (countsIn(group, area)) areas.add(area)
    found.set(group.id, areas)
  }
  return found
}

/** Where a line's `thing` shows, in each area it counts in. `areas` is from `areasById`. */
function placesFor(
  areas: ReadonlyMap<string, ReadonlySet<AccessArea>>,
  thing: string
): AccessPlace[] {
  const parsed = parseThing(thing)
  if (parsed === undefined) return []
  if (parsed.kind === "area") return [{ area: parsed.area, groups: [] }]
  if (parsed.kind === "item")
    return [{ area: parsed.area, groups: [], item: parsed.id }]
  if (parsed.kind === "conversation")
    return [{ area: parsed.area, groups: [], conversation: parsed.id }]
  return ACCESS_AREAS.filter(
    (area) =>
      (parsed.area === undefined || parsed.area === area) &&
      parsed.ids.every((id) => areas.get(id)?.has(area) === true)
  ).map((area) => ({
    area,
    groups: parsed.ids.map((id) => ({ id, sure: 100 })),
  }))
}

/** Every thing the rules name: the areas, each group, and whatever a line starts from. */
function thingsIn(layers: readonly GateAccessRules[]): string[] {
  return [
    ...new Set([
      ...ACCESS_AREAS.map(areaThing),
      ...layers.flatMap((layer) => [
        ...layer.groups.map((group) => groupThing(group.id)),
        ...layer.lines.map((line) => line.thing),
      ]),
    ]),
  ]
}

/** The most a party gets anywhere in an area: what decides whether a tool is worth offering. */
export function widest(
  layers: readonly GateAccessRules[],
  area: AccessArea,
  party: string
): { see: number; act: AccessAct } {
  let see = 0
  let act: AccessAct = 0
  const prepared = prepare(layers, area, party)
  const areas = areasById(layers)
  for (const thing of thingsIn(layers))
    for (const place of placesFor(areas, thing)) {
      if (place.area !== area) continue
      const found = decideAll(prepared, place)
      see = Math.max(see, found.see)
      if (found.act > act) act = found.act
    }
  return { see, act }
}

export type AccessChange = {
  party: string
  /** The `thing` the change shows on. */
  thing: string
  area: AccessArea
  before: AccessDecision
  after: AccessDecision
  /** Whether it lets more through, or lets the party do more. */
  wider: boolean
  /**
   * What a line about this thing itself opens: some item it was about gets more, or more may be done
   * with it. Empty where the thing only follows a wider line, which has a change of its own.
   */
  opens: readonly Half[]
  /**
   * Set when the change is not in a level: the group's real name starts or stops showing whatever
   * is hidden (ADR 0025). That holds in every area, and is told once.
   */
  name?: "shown" | "hidden"
}

const sameLevel = (a: AccessLevel, b: AccessLevel): boolean =>
  a.see === b.see &&
  a.act === b.act &&
  (a.see === 0 || (noWider(a, b) && noWider(b, a) && whenOf(a) === whenOf(b)))

/** Groups that mean something else after the change, so other items may fall in or out. */
function redefined(before: GateAccessRules, after: GateAccessRules): string[] {
  const meaning = (group: GateAccessGroup) =>
    JSON.stringify([
      group.kind,
      [...group.match].sort(),
      group.kind === "topic" ? [group.name, group.about] : [],
    ])
  return after.groups.flatMap((group) => {
    const was = before.groups.find(({ id }) => id === group.id)
    return was !== undefined && meaning(was) !== meaning(group)
      ? [group.id]
      : []
  })
}

/** The two halves of a line, so each is compared on its own. */
type Half = "see" | "act"

const says = (drawn: Drawn, half: Half) => drawn.line[half] !== undefined

/** Whether `a` gives more than `b` in this half. */
function gives(half: Half, a: GateAccessLine, b: GateAccessLine): boolean {
  if (half === "act") return (a.act ?? 0) > (b.act ?? 0)
  const nothing: Reading = { see: 0, hide: [] }
  return !noWider(reading(a) ?? nothing, reading(b) ?? nothing)
}

/** Whether every item `b` is about is one `a` is about too: `a` leaves each blank empty or the same. */
const covers = (a: Drawn, b: Drawn): boolean =>
  (a.topic === undefined || a.topic === b.topic) &&
  (a.who === undefined || a.who === b.who) &&
  (a.conversation === undefined || a.conversation === b.conversation) &&
  (a.item === undefined || a.item === b.item)

/**
 * The things whose lines open something in this area, for any mix of groups an item could be in.
 * An item can match many lines at once, so this looks at the lines and not at sample items:
 * a line that gives more than one it now overrides, or one that is gone and held back another.
 */
function opened(
  before: GateAccessRules,
  after: GateAccessRules,
  area: AccessArea,
  party: string
): Map<string, Half[]> {
  const found = new Map<string, Half[]>()
  const from = prepareOne(before, area, party)
  const to = prepareOne(after, area, party)
  const start = ({ start: { hide, ...level } }: Prepared): Drawn => ({
    line: { party, thing: "dial", ...level, hide: [...hide] },
    own: false,
    kind: false,
    closes: false,
  })
  const key = ({ line: { thing } }: Drawn) => thing
  const under = (a: Drawn, b: Drawn) =>
    b.line.thing === "dial" ? a.line.thing !== "dial" : closer(a, b)
  const shown = (one: Drawn) =>
    key(one) === "dial" ? areaThing(area) : key(one)
  const base = (one: Drawn) =>
    key(one) === "dial" || key(one) === areaThing(area)
  for (const half of ["see", "act"] as const) {
    const lines = (rules: Prepared) => {
      const own = rules.lines.filter((one) => says(one, half))
      // The area's own line stands in for the dial.
      return own.some((one) => one.line.thing === areaThing(area))
        ? own
        : [...own, start(rules)]
    }
    const was = lines(from)
    const is = lines(to)
    const line = (one: Drawn) => (base(one) ? "" : key(one))
    const add = (one: Drawn) => {
      const halves = found.get(shown(one)) ?? []
      if (!halves.includes(half)) found.set(shown(one), [...halves, half])
    }
    const wasBy = new Map(was.map((one) => [line(one), one]))
    const isBy = new Map(is.map((one) => [line(one), one]))
    for (const now of is) {
      const old = wasBy.get(line(now))
      if (old !== undefined) {
        if (gives(half, now.line, old.line)) add(now)
        continue
      }
      // What only ever closes overrides nothing.
      if (now.closes || (half === "act" && now.topic !== undefined)) continue
      // A line that already gave every such item as much, so that this one narrows it.
      const had = was.filter(
        (one) =>
          key(one) !== "dial" &&
          !one.closes &&
          !(half === "act" && one.topic !== undefined) &&
          covers(one, now) &&
          !gives(half, now.line, one.line)
      )
      if (
        was.some(
          (one) =>
            under(now, one) &&
            gives(half, now.line, one.line) &&
            !had.some((wider) => under(wider, one))
        )
      )
        add(now)
    }
    for (const old of was) {
      if (isBy.has(line(old))) continue
      if (
        is.some(
          (one) =>
            (one.item === undefined || old.item === undefined
              ? !under(one, old)
              : // The one that is left may be about something kept in this one (`heldTo`).
                half === "see" && KEPT_AREAS.includes(area)) &&
            gives(half, one.line, old.line)
        )
      )
        add(old)
    }
  }
  return found
}

const NO_RULES: GateAccessRules = { edition: 1, dial: 0, groups: [], lines: [] }

/**
 * What changing the rules changes, for every party, in every area and for every group and item a
 * line names. `before` and `after` are layers; the last of each is the one in force, because a
 * layer is stored only when it opens nothing the one under it does not. A line about a person that
 * rules from before `groupAreas` hold in an area where nobody is named is left out there, unless
 * that is the only place where it opens something: `opensAccess` counts it, so it has to show.
 */
export function accessChanges(
  before: readonly GateAccessRules[],
  after: readonly GateAccessRules[],
  parties: readonly string[]
): AccessChange[] {
  const from = before.at(-1) ?? NO_RULES
  const to = after.at(-1) ?? NO_RULES
  const both = [...before, ...after]
  const areas = areasById(both)
  const places = thingsIn(both).flatMap((thing) =>
    placesFor(areas, thing).map((place) => ({ thing, place }))
  )
  const meant = redefined(from, to)
  const does = new Map<string, Set<AccessArea>>()
  for (const group of both.flatMap((layer) => layer.groups))
    does.set(
      group.id,
      new Set([...(does.get(group.id) ?? []), ...groupAreas(group)])
    )
  /** Whether a line can do anything in an area, so that a change of it there is worth showing. */
  const shows = (thing: string, area: AccessArea): boolean => {
    const parsed = parseThing(thing)
    return (
      parsed?.kind !== "group" ||
      parsed.ids.every((id) => does.get(id)?.has(area) === true)
    )
  }
  const changes = parties.flatMap((party) => {
    const found: AccessChange[] = []
    const elsewhere: AccessChange[] = []
    for (const area of ACCESS_AREAS) {
      const opens = opened(from, to, area, party)
      const old = nearby(prepare(before, area, party), area)
      const now = nearby(prepare(after, area, party), area)
      const at = (thing: string, place: AccessPlace): AccessChange => {
        const was = decideAll(old(place), place)
        const is = decideAll(now(place), place)
        return {
          party,
          thing,
          area,
          before: was,
          after: is,
          wider: opens.has(thing) || !noWider(is, was) || is.act > was.act,
          opens: opens.get(thing) ?? [],
        }
      }
      const plain = at(areaThing(area), { area, groups: [] })
      const redrawn = (thing: string) => {
        const parsed = parseThing(thing)
        return (
          parsed?.kind === "group" &&
          parsed.ids.some((id) => meant.includes(id)) &&
          both.some((layer) =>
            layer.lines.some(
              (line) => line.party === party && line.thing === thing
            )
          )
        )
      }
      for (const { thing, place } of places) {
        if (place.area !== area) continue
        if (!shows(thing, area)) {
          if (opens.has(thing)) elsewhere.push(at(thing, place))
          continue
        }
        const change = at(thing, place)
        if (redrawn(thing))
          found.push({ ...change, wider: true, opens: ["see", "act"] })
        else if (thing === plain.thing) {
          if (change.wider || !sameLevel(change.before, change.after))
            found.push(change)
        } else if (
          opens.has(thing) ||
          // One that only follows its area is already told by the area.
          (!sameLevel(change.before, change.after) &&
            !(
              sameLevel(plain.before, change.before) &&
              sameLevel(plain.after, change.after)
            ))
        )
          found.push(change)
      }
    }
    const told = new Set(
      found.filter(({ opens }) => opens.length > 0).map(({ thing }) => thing)
    )
    return [...found, ...elsewhere.filter((change) => !told.has(change.thing))]
  })
  return [...changes, ...listChanges(before, after, parties)]
}

/**
 * Whose real name starts or stops showing, for each party something is hidden from. It counts while
 * nothing is open to that party too: a name on the list must never wait there unsigned. An AI model
 * eido asks gets no real name either way, so nothing changes for one.
 */
function listChanges(
  before: readonly GateAccessRules[],
  after: readonly GateAccessRules[],
  parties: readonly string[]
): AccessChange[] {
  const shown = newlyListed(before, after)
  const hidden = newlyListed(after, before).filter((id) => !shown.includes(id))
  const reads = (party: string) =>
    !isModelParty(party) &&
    ACCESS_PARTIES.every((one) => one.id !== party || one.reads)
  return parties.filter(reads).flatMap((party) =>
    [...shown, ...hidden].map((id): AccessChange => {
      const place = { area: LISTED_IN, groups: [{ id, sure: 100 }] }
      const wider = shown.includes(id)
      return {
        party,
        thing: groupThing(id),
        area: LISTED_IN,
        before: decide(before, place, party),
        after: decide(after, place, party),
        wider,
        opens: wider ? ["see"] : [],
        name: wider ? "shown" : "hidden",
      }
    })
  )
}

/** A group that now stands for something the owner has not seen, and what it was. */
export type GroupChange = { was: GateAccessGroup; group: GateAccessGroup }

const nameKey = ({ name }: GateAccessGroup) => name.trim().toLowerCase()

/** Whether a group's name now stands for someone or something it did not, or it has another name. */
const meansMore = (was: GateAccessGroup, group: GateAccessGroup): boolean =>
  group.kind !== was.kind ||
  group.name !== was.name ||
  group.match.some((entry) => !was.match.includes(entry)) ||
  (group.kind === "topic" && group.about !== was.about)

/**
 * The groups that mean more than they did in some layer of the rules in force. A signature over a
 * rule shows the name of its group and not who is in it, so what a name stands for changes with a
 * signature too, also while no rule names it. A group that is new, but has the name of one that is
 * or was there, is held to that one. One that only lost an address is not here: where a rule names
 * it, `redefined` counts that.
 */
export const groupChanges = (
  before: readonly GateAccessRules[],
  after: GateAccessRules
): GroupChange[] =>
  after.groups.flatMap((group) => {
    const known = before.flatMap(({ groups }) => {
      const own = groups.find(({ id }) => id === group.id)
      return own === undefined
        ? groups.filter((one) => nameKey(one) === nameKey(group))
        : [own]
    })
    const was = known.find((one) => meansMore(one, group))
    return was === undefined ? [] : [{ was, group }]
  })

/**
 * Whether new rules let any party get or do more anywhere, or change what a group stands for. They
 * then need the owner's passkey.
 */
export function opensAccess(
  before: readonly GateAccessRules[],
  after: readonly GateAccessRules[],
  parties: readonly string[]
): boolean {
  const ended = (layers: readonly GateAccessRules[]) =>
    layers.some((rules) => rules.linesOnly === true)
  if (ended(before) && !ended(after)) return true
  const from = before.at(-1) ?? NO_RULES
  const to = after.at(-1) ?? NO_RULES
  // First, because it is quicker than every change with what it was before.
  return (
    after.some((rules) => groupChanges(before, rules).length > 0) ||
    parties.some((party) =>
      ACCESS_AREAS.some((area) => opened(from, to, area, party).size > 0)
    ) ||
    accessChanges(before, after, parties).some((change) => change.wider)
  )
}

/** What is new in rules that are about to be saved, and could not do what it seems to. */
function uselessNews(
  rules: GateAccessRules,
  inForce: readonly GateAccessRules[]
): string | undefined {
  const known = inForce.flatMap((layer) => layer.groups)
  const drawn = new Set(
    inForce.flatMap((layer) =>
      layer.lines.map((line) => `${line.party} ${line.thing}`)
    )
  )
  const anywhere = (group: GateAccessGroup) =>
    groupAreas({ ...group, areas: [] })
  const misplaced = (group: GateAccessGroup) =>
    `${group.name} can only be found in ${anywhere(group).includes("calendar") ? "email, texts and the calendar" : "email and texts"}: nothing else says who it is from`
  for (const group of rules.groups) {
    if (group.kind === "topic") continue
    const was = known.filter((one) => one.id === group.id)
    const areas = anywhere(group)
    if (
      group.areas.some(
        (area) =>
          !areas.includes(area) && !was.some((one) => one.areas.includes(area))
      )
    )
      return misplaced(group)
    const lost = group.match.find(
      (entry) =>
        lacksCountryCode(entry) && !was.some((one) => one.match.includes(entry))
    )
    if (lost !== undefined)
      return `${lost} has no country code, so eido cannot tell whose number it is: write it in full, such as +44 20 7946 0958`
  }
  for (const line of rules.lines) {
    const thing = parseThing(line.thing)
    if (
      thing?.kind !== "group" ||
      thing.area === undefined ||
      drawn.has(`${line.party} ${line.thing}`)
    )
      continue
    for (const group of rules.groups)
      if (
        group.kind !== "topic" &&
        thing.ids.includes(group.id) &&
        !anywhere(group).includes(thing.area)
      )
        return misplaced(group)
  }
  return undefined
}

/**
 * What is wrong with a rules document that its schema cannot say, or undefined. For one that is
 * about to be saved, pass the rules `inForce`: what it adds to them also has to be able to do
 * something. Stored rules are not held to that, so they load, and closing a line of them works.
 */
export function accessRulesProblem(
  rules: GateAccessRules,
  inForce?: readonly GateAccessRules[]
): string | undefined {
  const ids = rules.groups.map((group) => group.id)
  if (new Set(ids).size !== ids.length) return "a group is listed twice"
  for (const group of rules.groups) {
    if (group.kind === "topic" && group.areas.length === 0)
      return `${group.name} is a topic with no area to look in`
    if (group.kind !== "topic" && group.match.length === 0)
      return `${group.name} has no address to match`
    if (
      group.kind === "sender" &&
      !(
        group.match.length === 1 &&
        SENDER_KINDS.some((kind) => kind.id === group.match[0])
      )
    )
      return `${group.name} is a kind of sender eido does not know`
    if (
      group.showName === true &&
      group.kind !== "person" &&
      group.kind !== "company"
    )
      return `${group.name} is no person or company, so it has no name to show`
    const open =
      group.showName === true ? group.match.find(isProviderEntry) : undefined
    if (open !== undefined)
      return `anyone can have an address at ${open}, so it cannot say that someone is ${group.name}: list their own address`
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
    if (line.when !== undefined && line.see === undefined)
      return "a line says when a model may read without how much"
    if (
      isModelParty(line.party) ? (line.act ?? 0) > 0 : line.when !== undefined
    )
      return isModelParty(line.party)
        ? "a line lets a model change something, and it can only read"
        : "a line says when to ask someone that eido cannot ask"
    const thing = parseThing(line.thing)
    if (thing === undefined)
      return "a line starts at an area eido does not have"
    if (thing.kind !== "group") continue
    const kinds = thing.ids.map(
      (id) => rules.groups.find((group) => group.id === id)?.kind
    )
    if (kinds.includes(undefined))
      return "a line starts at a group that is not there"
    if (kinds.length === 2 && (kinds[0] !== "topic" || kinds[1] === "topic"))
      return "a line joins two groups that are not a topic and a sender"
  }
  return inForce === undefined ? undefined : uselessNews(rules, inForce)
}

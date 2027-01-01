import { createHmac, randomBytes } from "node:crypto"
import {
  HIDDEN,
  datesShown,
  decide,
  heldTo,
  itemLines,
  joinReading,
  maskedText,
  maskText,
  parseThing,
  seeZone,
  wholeId,
  sensitiveText,
} from "@eido/schemas"
import type {
  AccessAct,
  AccessArea,
  AccessDecision,
  AccessFacts,
  AccessTopicMatches,
  GateAccessGroup,
  GateAccessLine,
  GateAssistantLookFacts,
  MaskedItem,
} from "@eido/schemas"
import { decideItem, NOBODY } from "../decisions/places"
import { isDeterministicSensitive, sensitiveWords } from "../sensitivity"
import { ownWords, withoutStandIns } from "./own"
import type { OwnItem } from "./own"
import { peopleOn } from "./people"
import type { AccessNow, AssistantContext } from "./types"

// What one party gets of one item (ADR 0023). Every read tool asks this for each item it lists, so
// no tool decides anything itself.

type Access = Pick<AssistantContext, "party" | "access" | "policy" | "people">
/** Who asks, by which rules. */
type Asker = { party: string; access: () => Pick<AccessNow, "layers"> }

export type Shown = {
  level: AccessDecision
  /** What the item is about may be given: its title, and what it is filed under. */
  about: boolean
  /** Every word of it may be given. */
  every: boolean
  /**
   * The text with what the owner hides taken out. `under` is the title it stands under, `item`
   * every part of the item it is a part of.
   */
  text: (value: string, under?: string, item?: MaskedItem) => string
  /** The same of one field, by its key: one the party wrote by stand-in reads as it wrote it. */
  field: (
    key: string,
    value: string,
    under?: string,
    item?: MaskedItem
  ) => string
  /**
   * A field as it stands beside another while that is masked. One the party wrote by stand-in holds
   * a name now, and what is hidden for that name would say whose it is.
   */
  beside: (key: string, value: string) => string
  /** Whether a field is on a subject the owner hides, by their words and patterns. */
  sensitive: (key: string, value: string) => boolean
  /** A date or time, or that it is hidden. */
  when: <T extends string | null>(value: T) => T | typeof HIDDEN
}

/**
 * Who an item core reports is from and with. A chat is named by a number or by an address, so each
 * is tried as both. Whoever else is on it only closes. The kinds of sender are what core knows of
 * whoever sent it: without them, nobody could tell, which only closes too.
 */
export const factsOf = ({
  addresses,
  others = [],
  senderKinds,
}: Pick<
  GateAssistantLookFacts["items"][number],
  "addresses" | "others" | "senderKinds"
>): AccessFacts => ({
  addresses,
  handles: addresses,
  others,
  ...(senderKinds === undefined ? {} : { senderKinds }),
})

/**
 * A text that was cut, without the start of a stand-in the cut may have gone through: closed by a
 * guess, it could be someone else's.
 */
export const wholeStandIns = (cut: string): string =>
  cut.replace(/\[[^\][\n]{0,20}$/u, "")

/**
 * Whether one of these is about a subject the owner calls sensitive. Until they sign rules of their
 * own, one that holds an address or a long number is held back whole too, as it was before there
 * were rules: an update shows nobody anything new.
 */
export function flagged(access: Access, values: readonly string[]): boolean {
  const { sensitivity } = access.policy
  if (access.access().carriedOver === true)
    return values.some((value) => isDeterministicSensitive(value, sensitivity))
  const words = sensitiveWords(sensitivity)
  return values.some((value) => sensitiveText(value, words))
}

type Item = {
  id?: string
  /** The ids of what it is kept in: its project, its area, its list or its calendar. */
  within?: readonly string[]
  facts?: AccessFacts
  matches?: AccessTopicMatches
}

/**
 * What the party gets of one item: the more private of what the rules say of it and what a line
 * says of anything it is kept in (`heldTo`).
 */
export function levelIn(
  { access, party }: Asker,
  area: AccessArea,
  { within = [], ...item }: Item
): AccessDecision {
  const { layers } = access()
  const own = decideItem(layers, party, { area, ...item })
  return heldTo(own, layers, { area, party }, within)
}

/** The most the lines about these let the party do with what is kept in them. */
export const actIn = (
  { access, party }: Asker,
  area: AccessArea,
  within: readonly string[]
): AccessAct =>
  itemLines(access().layers, { area, party }, within).reduce<AccessAct>(
    (most, { line: { act = 2 } }) => (act < most ? act : most),
    2
  )

/** The ids of every single item in an area that a line of the party's is about. */
export const namedIn = ({ access, party }: Asker, area: AccessArea): string[] =>
  itemLines(access().layers, { area, party }).map(({ id }) => id)

/**
 * A field as it stands beside another while that is masked, for `own` of the item it is of
 * (`Shown.beside`).
 */
export function besideOwn(
  own: OwnItem | undefined,
  key: string,
  value: string
): string {
  const written = own?.(key, value)
  return written === undefined ? value : withoutStandIns(written)
}

/**
 * How much of an item goes to the party: `nothing`, only that it is there (`count`), that it is
 * there and private (`withheld`), or what `Shown` lets through. `values` are the texts that say
 * what the item is, and `fields` those of them the party may have written, by key: `own` reads what
 * it wrote by stand-in.
 */
export function showItem(
  access: Access,
  area: AccessArea,
  {
    values,
    fields = {},
    ...item
  }: Item & {
    values: readonly string[]
    fields?: Readonly<Record<string, string>>
  },
  own?: OwnItem
): Shown | "nothing" | "count" | "withheld" {
  const level = levelIn(access, area, item)
  const zone = seeZone(level.see)
  if (zone === "nothing" || zone === "count") return zone
  // What the party wrote is judged by its own words: that it is withheld would say something about
  // the name in it.
  const sensitive = (key: string, value: string) =>
    level.hide.includes("sensitive") &&
    flagged(access, [own?.(key, value) ?? value])
  if (
    (level.hide.includes("sensitive") && flagged(access, values)) ||
    Object.entries(fields).some(([key, value]) => sensitive(key, value))
  )
    return "withheld"
  const words = sensitiveWords(access.policy.sensitivity)
  const people = peopleOn(access, { hide: level.hide })
  const text: Shown["text"] = (value, under, item) => {
    const parts = maskText(value, {
      ...people,
      hide: level.hide,
      ...words,
      ...(under === undefined ? {} : { under }),
      ...(item === undefined ? {} : { item }),
    })
    // Nothing to hide: the owner's own spelling, which masking would fold.
    return parts.some((part) => "hidden" in part) ? maskedText(parts) : value
  }
  return {
    level,
    about: zone !== "who",
    every: zone === "every",
    text,
    field: (key, value, under, item) => {
      const written = own?.(key, value)
      return written === undefined
        ? text(value, under, item)
        : ownWords(written, words.terms)
    },
    beside: (key, value) => besideOwn(own, key, value),
    sensitive,
    when: (value) =>
      value !== null && level.hide.includes("when") ? HIDDEN : value,
  }
}

/** The areas where an item says who sent it, so where a line for someone can speak of it. */
const SENT: readonly AccessArea[] = ["email", "texts"]
/** The areas where no model judges what an item is about, so that any topic may be its. */
const UNJUDGED: readonly AccessArea[] = ["calendar", "todos"]

/** Whether a line for a group can speak of an item there. An event with guests may be anyone's. */
const counts = ({ kind, areas }: GateAccessGroup, area: AccessArea): boolean =>
  (areas.includes(area) || (areas.length === 0 && kind !== "topic")) &&
  (SENT.includes(area) ||
    kind === "topic" ||
    (kind === "sender" && area === "calendar"))

type Counting = {
  line: GateAccessLine & { see: number }
  /** What it is about, beside the area: one item, or the groups it names. */
  about: { id: string } | { groups: string[] } | undefined
}

/** The lines in force that say how much the party gets of something in an area. */
function linesIn({ access, party }: Asker, area: AccessArea): Counting[] {
  const { layers } = access()
  const groups = new Set(
    layers
      .flatMap((layer) => layer.groups)
      .filter((group) => counts(group, area))
      .map((group) => group.id)
  )
  return layers
    .flatMap((layer) => layer.lines)
    .flatMap((line): Counting[] => {
      const { see } = line
      if (line.party !== party || see === undefined) return []
      const said = { ...line, see }
      const thing = parseThing(line.thing)
      if (thing === undefined || (thing.area ?? area) !== area) return []
      if (thing.kind === "area") return [{ line: said, about: undefined }]
      if (thing.kind === "item")
        return [{ line: said, about: { id: thing.id } }]
      // Only the replies to one email are under it (`decideReply`), and it is not in the rules here.
      if (thing.kind === "conversation") return []
      return thing.ids.every((id) => groups.has(id))
        ? [{ line: said, about: { groups: thing.ids } }]
        : []
    })
}

/**
 * Every reading the party could get in an area: first of an item nobody could place, then of one
 * that is in no group, then of what each line in force there is about. An item in several of these
 * gets the more private of them.
 */
export function readings(
  access: Asker,
  area: AccessArea
): [AccessDecision, ...AccessDecision[]] {
  const { party } = access
  const { layers } = access.access()
  return [
    decideItem(layers, party, SENT.includes(area) ? { area } : ownItem(area)),
    ...(UNJUDGED.includes(area)
      ? []
      : [decide(layers, { area, groups: [] }, party)]),
    ...linesIn(access, area).flatMap(({ about }): AccessDecision[] => {
      if (about === undefined) return []
      if ("id" in about)
        return [decideItem(layers, party, { ...ownItem(area), id: about.id })]
      const matches = about.groups.map((id) => ({ id, sure: 100 }))
      return [decide(layers, { area, groups: matches }, party)]
    }),
  ]
}

const ownItem = (area: AccessArea) => ({ area, facts: NOBODY })

/** What the party gets of anything in an area, whatever it is: the least any reading of it gives. */
export const leastIn = (
  access: Pick<Access, "access" | "party">,
  area: AccessArea
): Pick<AccessDecision, "see" | "hide"> =>
  readings(access, area)
    .map(({ see, hide }) => ({ see, hide }))
    .reduce(joinReading)

/**
 * Whether the party gets the dates of all it is given in an area, of some, or of none. It is all
 * only when no line that counts there hides a date: a line that something closer overrides on its
 * own can still be what an item gets that also falls under others. A search by date finds the date
 * of anything it returns, so unless it is all, a tool looks as far for what has no date whatever it
 * was asked, and leaves out how far.
 */
export function datesIn(
  access: Pick<Access, "access" | "party">,
  area: AccessArea
): "all" | "some" | "none" {
  const given = readings(access, area).filter(({ see }) => see > 0)
  if (given.length > 0 && !given.some(datesShown)) return "none"
  return given.every(datesShown) &&
    linesIn(access, area).every(
      ({ line: { see, hide = [] } }) => see === 0 || datesShown({ see, hide })
    )
    ? "all"
    : "some"
}

/** Made when the gate starts and told to nobody, so what is made with it means nothing. */
const OWN_KEY = randomBytes(32)

/** A name for an id that tells nothing of it, the same each time while the gate runs. */
const opaque = (id: string): string =>
  createHmac("sha256", OWN_KEY).update(id).digest("hex")

/**
 * An event's id as a party is given it. That of a repeating event says when it starts, so it gets
 * another. eido refuses a change to one of those, so nothing needs the real one back.
 */
export const eventIdFor = (id: string): string =>
  wholeId("calendar", id) === id ? id : `repeats-${opaque(id).slice(0, 32)}`

/** The items in an order that tells nothing of them, the same each time while the gate runs. */
export function inNoOrder<T>(
  items: readonly T[],
  idOf: (item: T) => string
): T[] {
  return items
    .map((item) => ({ item, place: opaque(idOf(item)) }))
    .sort((a, b) => (a.place < b.place ? -1 : a.place > b.place ? 1 : 0))
    .map(({ item }) => item)
}

/**
 * The dated ones first, as they came. One without a date would tell it by where it stands, between
 * two dates or among the others without one, so those come last and in no order.
 */
export const datedFirst = <T>(
  items: readonly T[],
  dated: (item: T) => boolean,
  idOf: (item: T) => string
): T[] => [
  ...items.filter((item) => dated(item)),
  ...inNoOrder(
    items.filter((item) => !dated(item)),
    idOf
  ),
]

/** Views of a list: what may be given, how many are only known to be there, how many did not fit. */
export function listed<T extends object>(
  views: readonly (T | "nothing" | "count")[],
  most: number
): { items: T[]; onlyCounted?: number; truncated?: number } {
  const given = views.filter((view): view is T => typeof view === "object")
  const counted = views.filter((view) => view === "count").length
  return {
    items: given.slice(0, most),
    ...(counted > 0 ? { onlyCounted: counted } : {}),
    ...(given.length > most ? { truncated: given.length - most } : {}),
  }
}

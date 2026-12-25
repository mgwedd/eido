import {
  decide,
  maskedText,
  maskText,
  parseThing,
  seeZone,
} from "@eido/schemas"
import type {
  AccessArea,
  AccessDecision,
  AccessFacts,
  AccessTopicMatches,
  GateAccessGroup,
  GateAssistantLookFacts,
  MaskedItem,
} from "@eido/schemas"
import { decideItem, NOBODY } from "../decisions/places"
import { isDeterministicSensitive } from "../sensitivity"
import type { AssistantContext } from "./types"

// What one party gets of one item (ADR 0023). Every read tool asks this for each item it lists, so
// no tool decides anything itself.

export const HIDDEN = "[hidden]"

type Access = Pick<AssistantContext, "party" | "access" | "policy">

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

/** A value the owner's sensitivity rules flag. */
export function flagged(access: Access, values: readonly string[]): boolean {
  const { sensitivity } = access.policy
  return values.some((value) => isDeterministicSensitive(value, sensitivity))
}

/**
 * How much of an item goes to the party: `nothing`, only that it is there (`count`), that it is
 * there and private (`withheld`), or what `Shown` lets through. `values` are the texts that say
 * what the item is.
 */
export function showItem(
  access: Access,
  area: AccessArea,
  item: {
    id?: string
    values: readonly string[]
    facts?: AccessFacts
    matches?: AccessTopicMatches
  }
): Shown | "nothing" | "count" | "withheld" {
  const level = decideItem(access.access().layers, access.party, {
    area,
    ...item,
  })
  const zone = seeZone(level.see)
  if (zone === "nothing" || zone === "count") return zone
  if (level.hide.includes("sensitive") && flagged(access, item.values))
    return "withheld"
  return {
    level,
    about: zone !== "who",
    every: zone === "every",
    text: (value, under, item) => {
      const parts = maskText(value, {
        hide: level.hide,
        terms: access.policy.sensitivity.terms,
        ...(under === undefined ? {} : { under }),
        ...(item === undefined ? {} : { item }),
      })
      // Nothing to hide: the owner's own spelling, which masking would fold.
      return parts.some((part) => "hidden" in part) ? maskedText(parts) : value
    },
    when: (value) =>
      value !== null && level.hide.includes("when") ? HIDDEN : value,
  }
}

/** The areas where an item says who sent it, so where a line for someone can speak of it. */
const SENT: readonly AccessArea[] = ["email", "texts"]

/** Whether a line for a group can speak of an item there. An event with guests may be anyone's. */
const counts = (kind: GateAccessGroup["kind"], area: AccessArea): boolean =>
  SENT.includes(area) ||
  kind === "topic" ||
  (kind === "sender" && area === "calendar")

/**
 * Every reading the party could get in an area: of all of it first, then of what each line in
 * force there is about. An item in several of these gets the more private of them.
 */
export function readings(
  { access, party }: Pick<Access, "access" | "party">,
  area: AccessArea
): [AccessDecision, ...AccessDecision[]] {
  const { layers } = access()
  const groups = new Set(
    layers
      .flatMap((layer) => layer.groups)
      .filter((group) => counts(group.kind, area))
      .map((group) => group.id)
  )
  const lines = layers
    .flatMap((layer) => layer.lines)
    .filter((line) => line.party === party && line.see !== undefined)
  return [
    decideItem(layers, party, SENT.includes(area) ? { area } : ownItem(area)),
    ...lines.flatMap(({ thing }): AccessDecision[] => {
      const parsed = parseThing(thing)
      if (parsed?.kind === "item" && parsed.area === area)
        return [decideItem(layers, party, { ...ownItem(area), id: parsed.id })]
      if (
        parsed?.kind !== "group" ||
        (parsed.area !== undefined && parsed.area !== area) ||
        !parsed.ids.every((id) => groups.has(id))
      )
        return []
      const matches = parsed.ids.map((id) => ({ id, sure: 100 }))
      return [decide(layers, { area, groups: matches }, party)]
    }),
  ]
}

const ownItem = (area: AccessArea) => ({ area, facts: NOBODY })

/** Whether a party gets an item's date. What is only known to be there has none. */
export const datesShown = ({
  see,
  hide,
}: Pick<AccessDecision, "see" | "hide">): boolean =>
  see > 0 && seeZone(see) !== "count" && !hide.includes("when")

/**
 * Whether the party gets the dates of all it is given in an area, of some, or of none. A search by
 * date finds the date of anything it returns, so unless it is all, a tool looks as far as it can
 * whatever it was asked, and leaves out how far.
 */
export function datesIn(
  access: Pick<Access, "access" | "party">,
  area: AccessArea
): "all" | "some" | "none" {
  const given = readings(access, area).filter(({ see }) => see > 0)
  if (given.every(datesShown)) return "all"
  return given.some(datesShown) ? "some" : "none"
}

/** The dated ones first, as they came: between two dates, one without would tell its own. */
export const datedFirst = <T>(
  items: readonly T[],
  dated: (item: T) => boolean
): T[] => [
  ...items.filter((item) => dated(item)),
  ...items.filter((item) => !dated(item)),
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

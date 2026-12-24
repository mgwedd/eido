import {
  foldText,
  maskedText,
  maskText,
  seeZone,
  sensitiveText,
} from "@eido/schemas"
import type {
  AccessArea,
  AccessDecision,
  AccessFacts,
  AccessTopicMatches,
} from "@eido/schemas"
import { decideItem } from "../decisions/places"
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
  /** The text with what the owner hides taken out; `under` is the title it stands under. */
  text: (value: string, under?: string) => string
  /** A date or time, or that it is hidden. */
  when: <T extends string | null>(value: T) => T | typeof HIDDEN
}

/**
 * Who an item core reports is from and with. A chat is named by a number or by an address, so each
 * is tried as both. The kinds of sender are what core knows of whoever sent it: without them,
 * nobody could tell, which only closes.
 */
export const factsOf = (
  addresses: readonly string[],
  senderKinds?: readonly string[]
): AccessFacts => ({
  addresses,
  handles: addresses,
  ...(senderKinds === undefined ? {} : { senderKinds }),
})

/** A value the owner's sensitivity rules flag. */
export function flagged(access: Access, values: readonly string[]): boolean {
  const { sensitivity } = access.policy
  return values.some((value) =>
    [value, foldText(value)].some(
      (text) =>
        isDeterministicSensitive(text, sensitivity) ||
        sensitiveText(text, sensitivity.terms)
    )
  )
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
    text: (value, under) => {
      const parts = maskText(value, {
        hide: level.hide,
        terms: access.policy.sensitivity.terms,
        ...(under === undefined ? {} : { under }),
      })
      // Nothing to hide: the owner's own spelling, which masking would fold.
      return parts.some((part) => "hidden" in part) ? maskedText(parts) : value
    },
    when: (value) =>
      value !== null && level.hide.includes("when") ? HIDDEN : value,
  }
}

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

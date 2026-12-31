import { namesShown, onlyNames, whoShown } from "@eido/schemas"
import type { AccessArea, AccessSegment, GateAccessRules } from "@eido/schemas"
import type { AccessUnit } from "./units"

/** What shows of the people on an item where the rules hide people: those the owner lists. */
export interface Listed {
  /** Their names, of those the item holds. */
  shown: readonly string[]
  /**
   * Whom the item is from or with. Where eido cannot be sure of anyone, nobody: a stranger can use a
   * listed name. Left out where no address goes with a name, as in a payment.
   */
  whoAs?: readonly AccessSegment[]
}

/** For an AI that eido asks: it gets a stand-in for every name, and eido puts each back (ADR 0012). */
export const NOBODY_LISTED: Listed = { shown: [] }

/** The areas whose items are from or with someone who has an address. */
const FROM_SOMEONE: readonly AccessArea[] = ["email", "texts"]

export function listedOn(
  layers: readonly GateAccessRules[],
  {
    area,
    people,
    names,
    who,
    about,
    text,
  }: Pick<AccessUnit, "area" | "people" | "names" | "who" | "about" | "text">
): Listed {
  const held = [who, about, text].join("\n")
  const shown = namesShown(layers, people, names).filter((name) =>
    onlyNames(held, [name]).some((segment) => "text" in segment)
  )
  return {
    shown,
    ...(FROM_SOMEONE.includes(area) ? { whoAs: whoShown(layers, people) } : {}),
  }
}

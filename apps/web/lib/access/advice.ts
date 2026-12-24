import {
  areaThing,
  type AccessArea,
  type AccessDecision,
  type GateAccessRules,
} from "@eido/schemas"
import {
  areasFor,
  onlyCloses,
  partiesOf,
  partsOf,
  type AccessPair,
} from "@/lib/access/draft"

// What eido recommends when the owner draws a line (ADR 0023). Said once, and it stops nothing.

const RISKY: readonly AccessArea[] = ["money", "texts", "memories"]

/** What to say about a line that was just drawn, or undefined when there is nothing to add. */
export function adviceFor(
  rules: GateAccessRules,
  { thing, party: id }: AccessPair,
  level: Pick<AccessDecision, "see">
): string | undefined {
  const party = partiesOf(rules).find((one) => one.id === id)
  const parts = partsOf(rules, thing)
  if (
    party === undefined ||
    parts === undefined ||
    !party.reads ||
    party.zone === "mac" ||
    level.see === 0 ||
    onlyCloses(rules, thing)
  )
    return undefined
  if (
    parts.topic !== undefined &&
    areasFor(parts).some((area) => RISKY.includes(area))
  )
    return "Not recommended in Money, Texts or Memories: one wrong guess lets a private item through. It’s your choice."
  // No setting opens these, so any line here says so, however thin.
  if (thing === areaThing("memories"))
    return "eido keeps these to itself unless you open them. It’s your choice."
  return level.see >= 30 && thing === areaThing("texts")
    ? "These are other people’s words too. It’s your choice."
    : undefined
}

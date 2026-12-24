import {
  areaThing,
  type AccessDecision,
  type AccessParty,
  type GateAccessGroup,
} from "@eido/schemas"

// What eido recommends when the owner draws a line (ADR 0023). Said once, and it stops nothing.

const RISKY_TOPIC_AREAS = ["money", "texts"] as const

/** What to say about a line that was just drawn, or undefined when there is nothing to add. */
export function adviceFor(
  line: { thing: string; group?: GateAccessGroup },
  party: AccessParty,
  level: Pick<AccessDecision, "see">
): string | undefined {
  if (!party.reads || party.zone === "mac" || level.see === 0) return undefined
  if (
    line.group?.kind === "topic" &&
    RISKY_TOPIC_AREAS.some((area) => line.group?.areas.includes(area))
  )
    return "Not recommended in Money or Texts: one wrong guess lets a private item through. It’s your choice."
  if (level.see < 30) return undefined
  if (line.thing === areaThing("texts"))
    return "These are other people’s words too. It’s your choice."
  return "Hiding works well, not perfectly. What it has read can’t be taken back."
}

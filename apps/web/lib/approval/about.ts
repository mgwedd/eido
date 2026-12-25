import type { GateApprovalAbout, GatePrepareApproval } from "@eido/schemas"

// What the gate says beside a payload (GateApprovalAbout): which event, email or reminder an id
// names, and its own sentences. It is what eido has now, and never part of what is signed.

type Prepared = Pick<GatePrepareApproval, "kind" | "about">

/** The newest shape this version can show truly. */
const KNOWN_VERSION = 1

/** What the gate says of it, or undefined when it says nothing this version can show. */
export const aboutOf = ({
  about,
}: Pick<GatePrepareApproval, "about">): GateApprovalAbout | undefined =>
  about !== undefined && about.version <= KNOWN_VERSION ? about : undefined

/** Whether the gate named what a payload names only by id. True for a kind whose payload says it. */
function isNamed(kind: string, about: GateApprovalAbout | undefined): boolean {
  switch (kind) {
    case "calendar.edit":
      return about?.event?.now !== undefined && about.event.sent !== undefined
    case "calendar.delete":
      return about?.event?.now !== undefined
    case "email.trash":
      return about?.emails !== undefined
    default:
      return true
  }
}

/**
 * Why Approve stays off, or undefined when it does not: the owner cannot tell from an id which
 * event would change or which email would go.
 */
export function heldBecause(prepared: Prepared): string | undefined {
  const about = aboutOf(prepared)
  if (about?.missing?.waits === true) return about.missing.text
  return isNamed(prepared.kind, about)
    ? undefined
    : prepared.kind === "email.trash"
      ? "eido can’t say which email this is."
      : "eido can’t say which event this is."
}

type Said = Prepared & Pick<GatePrepareApproval, "warning">

/** Whether the gate warns of `fresh` in words that were not beside `seen`. */
export const warnsAnew = (fresh: Said, seen?: Said): boolean =>
  fresh.warning !== undefined && fresh.warning !== seen?.warning

/** Whether the gate says something of `fresh` that was not beside `seen`, so it is read first. */
export const saysMore = (fresh: Said, seen?: Said): boolean =>
  heldBecause(fresh) !== undefined ||
  warnsAnew(fresh, seen) ||
  (fresh.about !== undefined &&
    JSON.stringify(fresh.about) !== JSON.stringify(seen?.about))

/** The gate's note without the sentences that already stand beside the button. */
export function withoutNotes(
  rationale: string,
  about: GateApprovalAbout | undefined
): string {
  return (about?.notes ?? [])
    .reduce((kept, { text }) => kept.replace(text, ""), rationale)
    .replace(/ {2,}/g, " ")
    .trim()
}

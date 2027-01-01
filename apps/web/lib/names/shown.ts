import {
  ACCESS_PARTIES,
  type GateAccessGroup,
  type GateAccessRules,
  isModelParty,
} from "@eido/schemas"
import { removeGroup, saveGroup } from "@/lib/access/draft"
import {
  EMPTY_GROUP,
  freeId,
  groupFrom,
  matchEntry,
  shownProblem,
} from "@/lib/access/group-draft"

// The people and companies whose real name always shows (ADR 0025): a flag on a group of the access
// rules. This only changes the rules; showing a name is opening, which the owner signs.

/**
 * Everyone outside the Mac who gets a steady stand-in, or a listed name, by name: "Claude". An AI
 * model eido asks gets neither, but a stand-in made for that one question (ADR 0012).
 */
export const READERS = new Intl.ListFormat("en").format(
  ACCESS_PARTIES.filter(
    ({ id, reads, zone }) => reads && zone !== "mac" && !isModelParty(id)
  ).map(({ name }) => name)
)

export const readerName = (party: string): string =>
  ACCESS_PARTIES.find(({ id }) => id === party)?.name ?? party

/** Those whose name always shows, by name. */
export const shownGroups = (rules: GateAccessRules): GateAccessGroup[] =>
  rules.groups
    .filter((group) => group.showName === true)
    .sort((a, b) => a.name.localeCompare(b.name))

const sameName = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase()

export type NameDraft = {
  name: string
  /** One address, phone number or domain, as typed. */
  entry: string
}

/** An address or a number is one person's, a domain is a company's. Half typed it is a person's. */
export function kindOf(entry: string): "person" | "company" {
  const match = matchEntry(entry)
  return match === undefined || match.includes("@") || /^\+?\d+$/.test(match)
    ? "person"
    : "company"
}

export type NamePlan =
  | {
      /** The group as the rules will hold it. */
      group: GateAccessGroup
      /** It was in the rules already, so the name shows for everything it is matched by. */
      known: boolean
    }
  | { problem: { field: "name" | "match"; message: string } }

/** Starts the id of a group made here, so that hiding the name again leaves nothing behind. */
const MADE_HERE = "shown-"

/** The group whose name would always show: the one the rules have, or a new one. */
export function planFor(
  { name, entry }: NameDraft,
  rules: GateAccessRules
): NamePlan {
  if (/[,;\n]/.test(entry.trim()))
    return { problem: { field: "match", message: "Add one at a time." } }
  const match = matchEntry(entry)
  const kind = kindOf(entry)
  // A company is known to the readers by its name, so one under another name is another entry. So is
  // one person of a group that takes in a mail provider's whole domain.
  const known = rules.groups.find(
    (group) =>
      match !== undefined &&
      group.kind === kind &&
      group.match.includes(match) &&
      (kind === "person" || sameName(group.name, name)) &&
      shownProblem(group.match) === undefined
  )
  if (known?.showName === true)
    return {
      problem: {
        field: "match",
        message: `${known.name} always shows already.`,
      },
    }
  if (known !== undefined)
    return { group: { ...known, showName: true }, known: true }
  const made = groupFrom({ ...EMPTY_GROUP, kind, name, match: entry }, rules)
  if ("problem" in made)
    return {
      problem: {
        field: made.problem.field === "match" ? "match" : "name",
        message: made.problem.message,
      },
    }
  const unlisted = shownProblem(made.group.match)
  if (unlisted !== undefined)
    return { problem: { field: "match", message: unlisted } }
  return {
    group: {
      ...made.group,
      id: freeId(`${MADE_HERE}${made.group.name}`, rules),
      showName: true,
    },
    known: false,
  }
}

/** The rules without this name. A group made only for it goes; any other stays as it was. */
export function hideAgain(
  rules: GateAccessRules,
  group: GateAccessGroup
): GateAccessRules {
  const without = removeGroup(rules, group.id)
  if (
    group.id.startsWith(MADE_HERE) &&
    group.match.length === 1 &&
    group.areas.length === 0 &&
    without.lines.length === rules.lines.length
  )
    return without
  const hidden = { ...group }
  delete hidden.showName
  return saveGroup(rules, hidden)
}

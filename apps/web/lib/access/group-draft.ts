import {
  ACCESS_AREAS,
  type AccessArea,
  type GateAccessGroup,
  type GateAccessRules,
} from "@eido/schemas"

// A person, company or topic as the owner types it in, turned into the group the rules hold.

export type GroupDraft = {
  kind: GateAccessGroup["kind"]
  name: string
  /** Addresses, domains and numbers as typed, apart by commas or lines. */
  match: string
  about: string
  areas: readonly AccessArea[]
}

export const EMPTY_GROUP: GroupDraft = {
  kind: "person",
  name: "",
  match: "",
  about: "",
  areas: ["email", "docs"],
}

export const draftOf = (group: GateAccessGroup): GroupDraft => ({
  kind: group.kind,
  name: group.name,
  match: group.match.join("\n"),
  about: group.about,
  areas: group.areas,
})

/** The most groups the rules hold. */
export const MAX_GROUPS = 300
const MAX_MATCHES = 20

const DOMAIN =
  /^(?=.{4,253}$)(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}-]{2,63}$/u

/** An address, a domain or a phone number in the form the rules keep, or undefined. */
export function matchEntry(typed: string): string | undefined {
  const text = typed.trim().toLowerCase()
  if (text.length > 254) return undefined
  if (/^\+?[\d\s().-]+$/.test(text))
    return text.replace(/\D/g, "").length >= 7
      ? text.replace(/[^\d+]/g, "")
      : undefined
  const at = text.lastIndexOf("@")
  if (/\s/.test(text) || !DOMAIN.test(text.slice(at + 1))) return undefined
  return at === 0 ? text.slice(1) : text
}

/** "Rowan Hale" becomes "rowan-hale", with a number when that is taken. */
function idFor(name: string, rules: GateAccessRules): string {
  const base =
    name
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 34) || "group"
  const taken = new Set(rules.groups.map((group) => group.id))
  let id = base
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${String(n)}`
  return id
}

export type GroupProblem = {
  field: "name" | "match" | "areas"
  message: string
}

/** The group to put in the rules, or what has to be fixed first. */
export function groupFrom(
  draft: GroupDraft,
  rules: GateAccessRules,
  editing?: GateAccessGroup
): { group: GateAccessGroup } | { problem: GroupProblem } {
  const problem = (field: GroupProblem["field"], message: string) => ({
    problem: { field, message },
  })
  const name = draft.name.trim()
  if (name === "") return problem("name", "Give it a name.")
  const topic = draft.kind === "topic"
  const typed = topic
    ? []
    : draft.match.split(/[,;\n]/).filter((entry) => entry.trim() !== "")
  const match: string[] = []
  for (const entry of typed) {
    const checked = matchEntry(entry)
    if (checked === undefined)
      return problem(
        "match",
        `“${entry.trim().slice(0, 60)}” is not an email address, a domain or a phone number.`
      )
    if (!match.includes(checked)) match.push(checked)
  }
  if (!topic && match.length === 0)
    return problem("match", "Add an email address, a domain or a phone number.")
  if (match.length > MAX_MATCHES)
    return problem("match", `At most ${String(MAX_MATCHES)}.`)
  if (topic && draft.areas.length === 0)
    return problem("areas", "Pick at least one area.")
  if (editing === undefined && rules.groups.length >= MAX_GROUPS)
    return problem("name", `At most ${String(MAX_GROUPS)}. Remove one first.`)
  return {
    group: {
      id: editing?.id ?? idFor(name, rules),
      kind: draft.kind,
      name,
      match,
      about: topic ? draft.about.trim() : "",
      // A person or company counts everywhere until the owner narrows it on the panel.
      areas: topic
        ? ACCESS_AREAS.filter((area) => draft.areas.includes(area))
        : (editing?.areas ?? []),
    },
  }
}

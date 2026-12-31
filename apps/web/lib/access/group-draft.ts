import {
  ACCESS_AREAS,
  isProviderEntry,
  lacksCountryCode,
  matchEntry as entryOf,
  SENDER_KINDS,
  type AccessArea,
  type GateAccessGroup,
  type GateAccessRules,
  type SenderKind,
} from "@eido/schemas"

// A kind of sender, topic, person or company as the owner picks or types it, turned into the group
// the rules hold.

export type GroupDraft = {
  kind: GateAccessGroup["kind"]
  name: string
  /** Addresses, domains and numbers as typed, apart by commas or lines. */
  match: string
  about: string
  areas: readonly AccessArea[]
  /** The kind of sender picked, by its id. */
  sender?: string
}

/**
 * A general rule goes further than one for a name, so a kind of sender comes first. A topic is
 * looked for everywhere to start with but in memories: those open only where the owner says so.
 */
export const EMPTY_GROUP: GroupDraft = {
  kind: "sender",
  name: "",
  match: "",
  about: "",
  areas: ACCESS_AREAS.filter((area) => area !== "memories"),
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

/**
 * An address, a domain or a phone number in the form the rules keep, or undefined. A number without
 * its country code is none, since the gate refuses it.
 */
export function matchEntry(typed: string): string | undefined {
  const text = typed.trim().toLowerCase()
  if (text.length > 254 || lacksCountryCode(text)) return undefined
  const entry = entryOf(text)
  if (entry !== undefined && "phone" in entry)
    return text.normalize("NFKC").replace(/[^\d+]/g, "")
  const at = text.lastIndexOf("@")
  if (/\s/.test(text) || !DOMAIN.test(text.slice(at + 1))) return undefined
  return at === 0 ? text.slice(1) : text
}

/** "Rowan Hale" becomes "rowan-hale", with a number when that is taken. */
export function freeId(name: string, rules: GateAccessRules): string {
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

/** The group a kind of sender gets in the rules: the one it has, or a new one. */
export const senderGroup = (
  kind: SenderKind,
  rules: GateAccessRules
): GateAccessGroup =>
  rules.groups.find(
    (group) => group.kind === "sender" && group.match.includes(kind.id)
  ) ?? {
    id: freeId(kind.id, rules),
    kind: "sender",
    name: kind.name,
    match: [kind.id],
    about: "",
    areas: [],
  }

export type GroupProblem = {
  field: "name" | "match" | "areas" | "sender"
  message: string
}

/** Why these cannot say whose real name always shows, as the gate has it. */
export function shownProblem(match: readonly string[]): string | undefined {
  const open = match.find(isProviderEntry)
  return open === undefined
    ? undefined
    : `Anyone can have an address at ${open}. Add their own address instead.`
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
  if (editing === undefined && rules.groups.length >= MAX_GROUPS)
    return problem(
      draft.kind === "sender" ? "sender" : "name",
      `At most ${String(MAX_GROUPS)}. Remove one first.`
    )
  if (draft.kind === "sender") {
    const kind = SENDER_KINDS.find((one) => one.id === draft.sender)
    return kind === undefined
      ? problem("sender", "Pick one.")
      : { group: senderGroup(kind, rules) }
  }
  const name = draft.name.trim()
  if (name === "") return problem("name", "Give it a name.")
  const topic = draft.kind === "topic"
  const typed = topic
    ? []
    : draft.match.split(/[,;\n]/).filter((entry) => entry.trim() !== "")
  const match: string[] = []
  for (const entry of typed) {
    // One that is in force already is left as it is.
    const checked =
      matchEntry(entry) ?? editing?.match.find((old) => old === entry.trim())
    if (checked === undefined)
      return problem(
        "match",
        lacksCountryCode(entry)
          ? `Start ${entry.trim().slice(0, 60)} with + and its country code.`
          : `“${entry.trim().slice(0, 60)}” is not an email address, a domain or a phone number.`
      )
    if (!match.includes(checked)) match.push(checked)
  }
  if (!topic && match.length === 0)
    return problem("match", "Add an email address, a domain or a phone number.")
  if (match.length > MAX_MATCHES)
    return problem("match", `At most ${String(MAX_MATCHES)}.`)
  if (topic && draft.areas.length === 0)
    return problem("areas", "Pick at least one area.")
  // The form does not show this one, so it must not drop it either. A topic has no name to show.
  const listed = !topic && editing?.showName === true
  const unlisted = listed ? shownProblem(match) : undefined
  if (unlisted !== undefined) return problem("match", unlisted)
  return {
    group: {
      id: editing?.id ?? freeId(name, rules),
      kind: draft.kind,
      name,
      match,
      about: topic ? draft.about.trim() : "",
      // A person or company counts wherever Eido can know them, until the owner narrows it.
      areas: topic
        ? ACCESS_AREAS.filter((area) => draft.areas.includes(area))
        : (editing?.areas ?? []),
      ...(listed ? { showName: true } : {}),
    },
  }
}

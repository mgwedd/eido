import {
  ACCESS_AREAS,
  AREA_WORDS,
  SENDER_KINDS,
  type GateAccessGroup,
  type GateAccessRules,
  type GateAccessView,
} from "@eido/schemas"
import { partsOf } from "@/lib/access/draft"

// What a group stands for behind its name. The whole rules are signed, groups and their addresses
// included, so wherever a name is shown to be signed this is shown with it.

export type Holding = { id: string; name: string; entries: string[] }

/** One address, domain or number as it is, or a kind of sender in words. */
const entryOf = ({ kind }: GateAccessGroup, entry: string): string =>
  (kind === "sender"
    ? SENDER_KINDS.find(({ id }) => id === entry)?.name
    : undefined) ?? entry

/** Whose mail counts as theirs, or what a topic is about. Empty where the name says it already. */
export const entriesOf = (group: GateAccessGroup): string[] =>
  group.kind === "topic"
    ? group.about === ""
      ? []
      : [group.about]
    : group.match
        .map((entry) => entryOf(group, entry))
        .filter((entry) => entry !== group.name)

/** What the groups of a rule stand for. Empty for one about an area or an item. */
export function holdingsOf(rules: GateAccessRules, thing: string): Holding[] {
  const { topic, who } = partsOf(rules, thing) ?? {}
  return [topic, who].flatMap((group) => {
    if (group === undefined) return []
    const entries = entriesOf(group)
    return entries.length === 0
      ? []
      : [{ id: group.id, name: group.name, entries }]
  })
}

/** A group that is not what it was when the rules were last signed, or what it is in force. */
export type GroupChange = {
  id: string
  name: string
  what: "New" | "Changed" | "Taken out"
  parts: { label: string; entries: string[] }[]
}

const KIND_WORDS: Readonly<Record<GateAccessGroup["kind"], string>> = {
  person: "A person",
  company: "A company",
  sender: "A kind of sender",
  topic: "A topic",
}

/** Someone with no areas named counts wherever eido knows who an item is from. */
const areasPart = (label: string, group: GateAccessGroup) => ({
  label,
  entries:
    group.areas.length > 0
      ? ACCESS_AREAS.filter((area) => group.areas.includes(area)).map(
          (area) => AREA_WORDS[area]
        )
      : [
          group.kind === "topic"
            ? "Nowhere"
            : "Anywhere eido knows who it is from",
        ],
})

/** Undefined when both are the same, but for the order of what they hold. */
function changeOf(
  was: GateAccessGroup | undefined,
  now: GateAccessGroup
): GroupChange | undefined {
  const { id, name } = now
  if (was === undefined) {
    const entries = entriesOf(now)
    const label = now.kind === "topic" ? "Is about" : "Stands for"
    return {
      id,
      name,
      what: "New",
      parts: [
        ...(entries.length === 0 ? [] : [{ label, entries }]),
        ...(now.areas.length === 0 ? [] : [areasPart("Counts in", now)]),
      ],
    }
  }
  const parts: GroupChange["parts"] = []
  if (was.name !== name)
    parts.push({ label: "Was called", entries: [was.name] })
  if (was.kind !== now.kind)
    parts.push({ label: "Was", entries: [KIND_WORDS[was.kind]] })
  const added = now.match.filter((entry) => !was.match.includes(entry))
  const taken = was.match.filter((entry) => !now.match.includes(entry))
  if (added.length > 0)
    parts.push({
      label: "Added",
      entries: added.map((one) => entryOf(now, one)),
    })
  if (taken.length > 0)
    parts.push({
      label: "Taken out",
      entries: taken.map((one) => entryOf(was, one)),
    })
  if (was.about !== now.about) {
    parts.push({ label: "Is about", entries: [now.about || "Nothing said"] })
    if (was.about !== "")
      parts.push({ label: "Was about", entries: [was.about] })
  }
  if (
    ACCESS_AREAS.some(
      (area) => was.areas.includes(area) !== now.areas.includes(area)
    )
  )
    parts.push(areasPart("Counts in", now), areasPart("Counted in", was))
  return parts.length === 0 ? undefined : { id, name, what: "Changed", parts }
}

/**
 * Every group of the draft that differs from the rules last signed, or from those in force, then
 * those it no longer has. Rules that failed their check say nothing of what was signed, so then
 * each group is new.
 */
export function signedGroupChanges(
  {
    verified,
    rules,
    signed,
  }: Pick<GateAccessView, "verified" | "rules" | "signed">,
  draft: GateAccessRules
): GroupChange[] {
  const before = verified ? [(signed ?? rules).groups, rules.groups] : []
  const kept = new Set(draft.groups.map((group) => group.id))
  const gone = new Map(
    before
      .flat()
      .filter((group) => !kept.has(group.id))
      .map((group) => [group.id, group.name])
  )
  return [
    ...draft.groups.flatMap((group) => {
      const own = before.map((groups) =>
        groups.find((old) => old.id === group.id)
      )
      if (own.length === 0) own.push(undefined)
      for (const was of own) {
        const change = changeOf(was, group)
        if (change !== undefined) return [change]
      }
      return []
    }),
    ...[...gone].map(([id, name]): GroupChange => ({
      id,
      name,
      what: "Taken out",
      parts: [],
    })),
  ]
}

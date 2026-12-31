import {
  ACCESS_AREAS,
  actInWords,
  areaThing,
  parseThing,
  ruleSentence,
  seeInWords,
  SENDER_KINDS,
  type AccessAct,
  type AccessArea,
  type AccessDecision,
  type AccessHide,
  type AccessWhen,
  type GateAccessGroup,
  type GateAccessRules,
  type RuleBlank,
  type RulePart,
} from "@eido/schemas"
import {
  actLimit,
  areasFor,
  levelAt,
  lineOf,
  partiesOf,
  partsOf,
  placeOf,
  readLimit,
  removeLine,
  saveGroup,
  setAct,
  setReading,
  setSee,
  setWhen,
  thingOf,
  withLine,
  type AccessPair,
  type AccessParts,
} from "@/lib/access/draft"
import { MAX_GROUPS, senderGroup } from "@/lib/access/group-draft"

// A rule as a sentence with blanks (ADR 0023), and what filling or clearing one does to the draft.
// The words come from the shared `ruleSentence`; the choices beside it edit the same line.

/** The line on screen, and the area it is looked at in. */
export type ShownPair = AccessPair & { area: AccessArea }

/**
 * The `thing` its sentence names. With no line of its own, what is on screen comes from wider
 * rules, which differ by area, so the sentence is about the area it is looked at in.
 */
function saidThing(rules: GateAccessRules, at: ShownPair): string {
  const parsed = parseThing(at.thing)
  if (
    parsed?.kind !== "group" ||
    parsed.area !== undefined ||
    lineOf(rules, at) !== undefined
  )
    return at.thing
  const parts = partsOf(rules, at.thing)
  const { area } = placeOf(rules, at.thing, at.area)
  return (parts && thingOf({ ...parts, area })) ?? at.thing
}

/** The blanks its sentence shows as filled. */
export const saidParts = (rules: GateAccessRules, at: ShownPair): AccessParts =>
  partsOf(rules, saidThing(rules, at)) ?? {}

/** The rule on screen in words. A blank left empty is marked, and reads as any. */
export function sentenceOf(rules: GateAccessRules, at: ShownPair): RulePart[] {
  const thing = saidThing(rules, at)
  const line = lineOf(rules, at)
  const level = levelAt(rules, placeOf(rules, at.thing, at.area), at.party)
  const parts = ruleSentence(
    { party: at.party, thing, ...level, hide: [...level.hide] },
    rules.groups
  )
  if (line === undefined || saidParts(rules, at).area !== undefined)
    return parts
  // It counts in more than one area, and what the rule leaves out is not the same in each.
  const blankAt = (blank: RuleBlank) =>
    parts.findIndex((part) => "blank" in part && part.blank === blank)
  const see = blankAt("see")
  const hide = blankAt("hide")
  const act = blankAt("act")
  return parts.flatMap((part, index): RulePart[] => {
    if (line.see === undefined && see >= 0) {
      if (index === see)
        return [{ blank: "see", text: "as much as usual", empty: true }]
      if (index === see + 1) return [{ text: " of " }]
      // What is hidden goes with how much gets through.
      if (hide >= 0 && Math.abs(index - hide) <= 1) return []
    }
    if (line.act === undefined && act >= 0) {
      if (index === act - 1) return [{ text: ", and " }]
      if (index === act)
        return [{ blank: "act", text: "asks as usual", empty: true }]
    }
    return [part]
  })
}

/** The stops the amount can be set to. A rule from before can stand anywhere between two. */
export const seeStops = (
  area: AccessArea
): readonly { see: number; text: string }[] =>
  [0, 5, 15, 25, 45, 65, 85, 100].map((see) => ({
    see,
    text: seeInWords(see, area),
  }))

const STOPS = seeStops("email").map(({ see }) => see)

/** How many stops there are, for a control that goes by their order. */
export const LAST_STOP = STOPS.length - 1

/** Where an amount stands among the stops, from 0. */
export const stopIndex = (see: number): number => STOPS.indexOf(stopOf(see))

/**
 * The rules with a pair moved to a stop, from those a drag began at. Back where it began they are
 * the same rules again, so that a slip of the finger leaves nothing behind.
 */
export function moveTo(
  from: GateAccessRules,
  at: ShownPair,
  index: number
): GateAccessRules {
  const level = levelAt(from, placeOf(from, at.thing, at.area), at.party)
  const stop = STOPS[Math.min(Math.max(index, 0), LAST_STOP)] ?? 0
  if (stop === stopOf(level.see)) return from
  const most = readLimit(from, at, at.area)?.see ?? 100
  return setSee(from, at, Math.min(stop, most), at.area)
}

/** The stop an amount reads as. */
export const stopOf = (see: number): number =>
  seeStops("email").find(({ text }) => text === seeInWords(see, "email"))
    ?.see ?? 0

const ACTS = [0, 1, 2] as const

/** What a party may do in an area, in the words of the sentence. */
export const actStops = (
  party: string,
  area: AccessArea,
  named: boolean
): readonly { act: AccessAct; text: string }[] =>
  ACTS.map((act) => ({ act, text: actInWords(party, area, act, named) }))

/** Whether the sentence is about one person or company rather than a kind of sender or anyone. */
export const isNamed = ({ who }: AccessParts): boolean =>
  who?.kind === "person" || who?.kind === "company"

/** What the owner puts in a blank. A blank with nothing in it means any. */
export type Filled =
  | { blank: "party"; party: string }
  | { blank: "see"; see: number }
  /** With no area, the rule counts wherever its topic is looked for; `lookIn` turns these on too. */
  | { blank: "area"; area?: AccessArea; lookIn?: readonly AccessArea[] }
  | { blank: "topic"; id?: string }
  | { blank: "who"; id?: string }
  | { blank: "hide"; hide: readonly AccessHide[] }
  | { blank: "act"; act: AccessAct }
  | { blank: "when"; when: AccessWhen }

/** What a choice in the "from whom" list stands for: a group, or a kind of sender not used yet. */
export const kindChoice = (id: string): string => `kind:${id}`

/** The rules with the picked sender in them, and its group. Undefined when there is no room. */
function withSender(
  rules: GateAccessRules,
  id: string
): { rules: GateAccessRules; who: GateAccessGroup } | undefined {
  const kind = SENDER_KINDS.find((one) => kindChoice(one.id) === id)
  const who =
    kind === undefined
      ? rules.groups.find((group) => group.id === id)
      : senderGroup(kind, rules)
  if (who === undefined) return undefined
  if (rules.groups.includes(who)) return { rules, who }
  return rules.groups.length >= MAX_GROUPS
    ? undefined
    : { rules: saveGroup(rules, who), who }
}

/** Takes out the kinds of sender no line names any more, so they do not pile up. */
function tidied(rules: GateAccessRules, was: string): GateAccessRules {
  const who = partsOf(rules, was)?.who
  if (who?.kind !== "sender") return rules
  const used = rules.lines.some((line) => {
    const parsed = parseThing(line.thing)
    return parsed?.kind === "group" && parsed.ids.includes(who.id)
  })
  return used
    ? rules
    : { ...rules, groups: rules.groups.filter((group) => group !== who) }
}

/** Draws a line with what is on screen, so it can be changed from there. */
function drawn(
  rules: GateAccessRules,
  pair: AccessPair,
  level: AccessDecision,
  area: AccessArea
): GateAccessRules {
  const reads = partiesOf(rules).find((one) => one.id === pair.party)?.reads
  return reads === false
    ? withLine(rules, pair, { act: level.act })
    : setReading(rules, pair, { when: "fails", ...level }, area)
}

/** Moves a line to other blanks, where there is none. It keeps what it says, within the limits. */
function moved(
  rules: GateAccessRules,
  from: AccessPair,
  to: AccessPair,
  area: AccessArea
): GateAccessRules {
  const line = lineOf(rules, from)
  if (line === undefined) return rules
  const reads = partiesOf(rules).find((one) => one.id === to.party)?.reads
  let next = removeLine(rules, from)
  if (line.see !== undefined && reads !== false)
    next = setReading(
      next,
      to,
      { see: line.see, hide: line.hide ?? [], when: line.when ?? "fails" },
      area
    )
  if (line.act !== undefined) {
    const most = actLimit(next, to, area)
    next = setAct(next, to, line.act < most ? line.act : most, area)
  }
  return next
}

/** Where a line would be drawn: the party, and the blanks filled. */
export type RulePick = {
  party: string
  area?: AccessArea
  /** A group's id. */
  topic?: string
  /** A group's id, or a `kindChoice`. */
  who?: string
}

/** A rule at other blanks. `met`: there was one there already, which stays as it is. */
export type Placed = { rules: GateAccessRules; at: ShownPair; met?: true }

/** The rules with a topic looked for in these areas as well. */
const lookedForIn = (
  rules: GateAccessRules,
  topic: GateAccessGroup | undefined,
  areas: readonly AccessArea[]
): GateAccessRules =>
  topic === undefined || areas.every((area) => topic.areas.includes(area))
    ? rules
    : saveGroup(rules, {
        ...topic,
        areas: ACCESS_AREAS.filter(
          (area) => areas.includes(area) || topic.areas.includes(area)
        ),
      })

/**
 * Puts a rule at other blanks. `moves`: the one on screen was drawn in this draft, so it goes
 * there with what it says; otherwise it stays, and this only looks there. A rule that is there
 * already is never written over. `draws`: where there is no rule yet, one is drawn, starting from
 * what the party gets at `like`. Undefined when there is no room for another kind of sender.
 */
export function placeRule(
  rules: GateAccessRules,
  at: ShownPair,
  pick: RulePick,
  { moves, draws, like }: { moves: boolean; draws: boolean; like?: ShownPair }
): Placed | undefined {
  const sender =
    pick.who === undefined ? undefined : withSender(rules, pick.who)
  if (pick.who !== undefined && sender === undefined) return undefined
  const topic = rules.groups.find((group) => group.id === pick.topic)
  // Naming an area for a topic has it looked for there.
  const known = lookedForIn(
    sender?.rules ?? rules,
    topic,
    pick.area === undefined ? [] : [pick.area]
  )
  const filled: AccessParts = {
    area: pick.area,
    topic: known.groups.find((group) => group.id === pick.topic),
    who: sender?.who,
  }
  // Someone eido cannot know there would make a rule that never applies.
  const parts =
    areasFor(filled).length === 0 ? { ...filled, area: undefined } : filled
  // With every blank empty it is no rule at all, so it falls back to the area on screen.
  const thing = thingOf(parts) ?? areaThing(at.area)
  const { area } = placeOf(known, thing, at.area)
  const to: ShownPair = { thing, party: pick.party, area }
  const here = to.thing === at.thing && to.party === at.party
  const there = !here && lineOf(known, to) !== undefined
  if (moves && lineOf(rules, at) !== undefined) {
    if (here) return { rules: known, at: to }
    return there
      ? {
          rules: tidied(removeLine(known, at), at.thing),
          at: to,
          met: true,
        }
      : { rules: tidied(moved(known, at, to, area), at.thing), at: to }
  }
  if (lineOf(known, to) !== undefined)
    return { rules: known, at: to, ...(there && draws ? { met: true } : {}) }
  if (draws) {
    const from = like ?? to
    const level = levelAt(
      known,
      placeOf(known, from.thing, from.area),
      from.party
    )
    return { rules: drawn(known, to, level, area), at: to }
  }
  // Nothing is drawn at either end: look at the groups alone, which the table has a row for.
  const plain = thingOf({ ...parts, area: undefined })
  return { rules: known, at: { ...to, thing: plain ?? thing } }
}

/**
 * Fills or clears one blank of the sentence on screen. Only a rule drawn since `saved` moves with
 * its blanks. Beside one that is in force, a new rule starts.
 */
export function fillBlank(
  rules: GateAccessRules,
  saved: GateAccessRules,
  at: ShownPair,
  filled: Filled
): Placed | undefined {
  const level = levelAt(rules, placeOf(rules, at.thing, at.area), at.party)
  const same = (next: GateAccessRules) => ({ rules: next, at })
  switch (filled.blank) {
    case "see":
      return same(setSee(rules, at, filled.see, at.area))
    case "hide":
      return same(
        setReading(rules, at, { see: level.see, hide: filled.hide }, at.area)
      )
    case "act":
      return same(setAct(rules, at, filled.act, at.area))
    case "when":
      return same(setWhen(rules, at, filled.when, at.area))
    case "party":
    case "area":
    case "topic":
    case "who":
      break
  }
  const { area, item, topic, who } = saidParts(rules, at)
  const own = lineOf(rules, at) !== undefined && lineOf(saved, at) === undefined
  if (item !== undefined) {
    // One item stays that item; only who it is for can change.
    if (filled.blank !== "party" || filled.party === at.party)
      return same(rules)
    const to = { ...at, party: filled.party }
    return {
      rules:
        own && lineOf(rules, to) === undefined
          ? moved(rules, at, to, at.area)
          : rules,
      at: to,
    }
  }
  const known =
    filled.blank === "area" && filled.lookIn !== undefined
      ? lookedForIn(rules, topic, filled.lookIn)
      : rules
  const pick: RulePick = {
    party: filled.blank === "party" ? filled.party : at.party,
    area: filled.blank === "area" ? filled.area : area,
    topic: filled.blank === "topic" ? filled.id : topic?.id,
    who: filled.blank === "who" ? filled.id : who?.id,
  }
  const grouped = topic !== undefined || who !== undefined
  const draws =
    filled.blank === "area"
      ? grouped &&
        (filled.area === undefined || lineOf(rules, at) !== undefined)
      : filled.blank !== "party" && filled.id !== undefined
  return placeRule(known, at, pick, { moves: own, draws, like: at })
}

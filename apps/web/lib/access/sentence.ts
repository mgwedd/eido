import {
  ACCESS_AREAS,
  areaThing,
  parseThing,
  ruleSentence,
  SENDER_KINDS,
  sentenceText,
  type AccessAct,
  type AccessArea,
  type AccessDecision,
  type AccessHide,
  type AccessOffer,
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
  removeLine,
  saveGroup,
  setAct,
  setReading,
  thingOf,
  withLine,
  type AccessPair,
  type AccessParts,
} from "@/lib/access/draft"
import { MAX_GROUPS, senderGroup } from "@/lib/access/group-draft"

// A rule as a sentence with blanks (ADR 0023), and what filling or clearing one does to the draft.
// The words come from the shared `ruleSentence`; the dials and the graph edit the same line.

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
  // It counts in every area, and what the line leaves out is not the same in each.
  const blankAt = (blank: RuleBlank) =>
    parts.findIndex((part) => "blank" in part && part.blank === blank)
  const see = blankAt("see")
  const hide = blankAt("hide")
  const act = blankAt("act")
  return parts.flatMap((part, index): RulePart[] => {
    if (line.see === undefined && see >= 0) {
      if (index === see)
        return [{ blank: "see", text: "the usual amount", empty: true }]
      if (index === see + 1) return [{ text: " of " }]
      // What is hidden goes with how much gets through.
      if (hide >= 0 && Math.abs(index - hide) <= 1) return []
    }
    if (line.act === undefined && act >= 0) {
      if (index === act - 1) return [{ text: ", and " }]
      if (index === act)
        return [{ blank: "act", text: "acts as usual", empty: true }]
    }
    return [part]
  })
}

/** The words `ruleSentence` has for one blank, so a list of choices reads like the sentence. */
const wordsFor = (
  blank: RuleBlank,
  rule: Partial<Parameters<typeof ruleSentence>[0]>
): string =>
  ruleSentence(
    { party: "claude", thing: "area:email", see: 0, hide: [], act: 0, ...rule },
    []
  ).find((part) => "blank" in part && part.blank === blank)?.text ?? ""

/** The stops the amount can be set to in the sentence. The slider sets anything between. */
export const SEE_STOPS: readonly { see: number; text: string }[] = [
  0, 5, 15, 25, 45, 65, 85, 100,
].map((see) => ({ see, text: wordsFor("see", { see }) }))

/** The stop an amount reads as. */
export const stopOf = (see: number): number =>
  SEE_STOPS.find(({ text }) => text === wordsFor("see", { see }))?.see ?? 0

export const ACT_STOPS: readonly { act: AccessAct; text: string }[] = (
  [0, 1, 2] as const
).map((act) => ({ act, text: wordsFor("act", { act }) }))

export const AREA_STOPS: readonly { area: AccessArea; text: string }[] =
  ACCESS_AREAS.map((area) => ({
    area,
    text: wordsFor("area", { thing: areaThing(area) }),
  }))

/** What the owner puts in a blank. A blank with nothing in it means any. */
export type Filled =
  | { blank: "party"; party: string }
  | { blank: "see"; see: number }
  | { blank: "area"; area?: AccessArea }
  | { blank: "topic"; id?: string }
  | { blank: "who"; id?: string }
  | { blank: "hide"; hide: readonly AccessHide[] }
  | { blank: "act"; act: AccessAct }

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
    : setReading(rules, pair, level, area)
}

/** Moves a line to other blanks, in place of any there. It keeps what it says, within the limits. */
function moved(
  rules: GateAccessRules,
  from: AccessPair,
  to: AccessPair,
  area: AccessArea
): GateAccessRules {
  const line = lineOf(rules, from)
  if (line === undefined) return rules
  const reads = partiesOf(rules).find((one) => one.id === to.party)?.reads
  let next = removeLine(removeLine(rules, from), to)
  if (line.see !== undefined && reads !== false)
    next = setReading(next, to, { see: line.see, hide: line.hide ?? [] }, area)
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

/**
 * Puts a rule at other blanks. `moves`: a line the owner drew on screen goes there with what it
 * says; otherwise it stays, and this only looks there. `draws`: where there is no line yet, one is
 * drawn, so that it can be changed from what the party gets now. Undefined when there is no room
 * for another kind of sender.
 */
export function placeRule(
  rules: GateAccessRules,
  at: ShownPair,
  pick: RulePick,
  { moves, draws }: { moves: boolean; draws: boolean }
): { rules: GateAccessRules; at: ShownPair } | undefined {
  const sender =
    pick.who === undefined ? undefined : withSender(rules, pick.who)
  if (pick.who !== undefined && sender === undefined) return undefined
  const known = sender?.rules ?? rules
  const filled: AccessParts = {
    area: pick.area,
    topic: rules.groups.find((group) => group.id === pick.topic),
    who: sender?.who,
  }
  // A topic that is not looked for there would make a rule that never applies.
  const parts =
    areasFor(filled).length === 0 ? { ...filled, area: undefined } : filled
  // With every blank empty it is no rule at all, so it falls back to the area on screen.
  const thing = thingOf(parts) ?? areaThing(at.area)
  const { area } = placeOf(known, thing, at.area)
  const to: ShownPair = { thing, party: pick.party, area }
  if (moves && lineOf(rules, at) !== undefined)
    return to.thing === at.thing && to.party === at.party
      ? { rules, at: to }
      : { rules: tidied(moved(known, at, to, area), at.thing), at: to }
  if (lineOf(known, to) !== undefined) return { rules: known, at: to }
  if (draws) {
    // What the sentence on screen says goes with it; a rule made from nothing starts as things are.
    const from = moves ? at : to
    const level = levelAt(
      known,
      placeOf(known, from.thing, from.area),
      from.party
    )
    return { rules: drawn(known, to, level, area), at: to }
  }
  // Nothing is drawn at either end: look at the groups alone, which the graph has a place for.
  const plain = thingOf({ ...parts, area: undefined })
  return { rules: known, at: { ...to, thing: plain ?? thing } }
}

/** Fills or clears one blank of the sentence on screen. */
export function fillBlank(
  rules: GateAccessRules,
  at: ShownPair,
  filled: Filled
): { rules: GateAccessRules; at: ShownPair } | undefined {
  const level = levelAt(rules, placeOf(rules, at.thing, at.area), at.party)
  const same = (next: GateAccessRules) => ({ rules: next, at })
  switch (filled.blank) {
    case "see":
      return same(
        setReading(rules, at, { see: filled.see, hide: level.hide }, at.area)
      )
    case "hide":
      return same(
        setReading(rules, at, { see: level.see, hide: filled.hide }, at.area)
      )
    case "act":
      return same(setAct(rules, at, filled.act, at.area))
    case "party":
    case "area":
    case "topic":
    case "who":
      break
  }
  const { area, item, topic, who } = saidParts(rules, at)
  if (item !== undefined)
    // One item stays that item; only who it is for can change.
    return filled.blank === "party" && filled.party !== at.party
      ? {
          rules: moved(rules, at, { ...at, party: filled.party }, at.area),
          at: { ...at, party: filled.party },
        }
      : same(rules)
  const pick: RulePick = {
    party: filled.blank === "party" ? filled.party : at.party,
    area: filled.blank === "area" ? filled.area : area,
    topic: filled.blank === "topic" ? filled.id : topic?.id,
    who: filled.blank === "who" ? filled.id : who?.id,
  }
  const draws =
    filled.blank === "area"
      ? filled.area === undefined
      : filled.blank !== "party" && filled.id !== undefined
  return placeRule(rules, at, pick, { moves: true, draws })
}

/** One side of an offer, in the sentence's words and without the name it starts with. */
function sideWords(
  { party, area }: Pick<AccessOffer, "party" | "area">,
  level: AccessDecision
): { name: string; rest: string } {
  const parts = ruleSentence(
    { party, thing: areaThing(area), ...level, hide: [...level.hide] },
    []
  )
  const at = (blank: RuleBlank) =>
    parts.findIndex((part) => "blank" in part && part.blank === blank)
  const name = at("party") + 1
  // Each is about any topic from anyone, so that part goes without saying.
  return {
    name: sentenceText(parts.slice(0, name)),
    rest: sentenceText([
      ...parts.slice(name, at("area") + 1),
      ...parts.slice(at("who") + 1),
    ]),
  }
}

/** "Claude gets a short summary of email, with … hidden, and asks before every change." */
export function offerWords(offer: AccessOffer): {
  would: string
  today: string
} {
  const { name, rest } = sideWords(offer, offer.after)
  return {
    would: `${name}${rest}`,
    today: `Today it${sideWords(offer, offer.before).rest}`,
  }
}

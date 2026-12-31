import {
  ACCESS_PARTIES,
  actInWords,
  areasInWords,
  areaThing,
  AREA_WORDS,
  hideInWords,
  isModelParty,
  LEAST_TO_ASK,
  mostAct,
  noWider,
  seeInWords,
  type AccessArea,
  type AccessChange,
  type AccessDecision,
  type AccessHide,
  type AccessOffer,
  type AccessWhen,
  type GateAccessRules,
} from "@eido/schemas"
import {
  dialNameOf,
  levelAt,
  lineOf,
  midSentence,
  nameOf,
  partiesOf,
  partsOf,
  placeOf,
  thingOf,
  type AccessPair,
} from "@/lib/access/draft"
import { holdingsOf, type Holding } from "@/lib/access/holdings"
import { isNamed } from "@/lib/access/sentence"
import { partyName } from "@/lib/activity-runs"
import { listed } from "@/lib/listed"

// What a change of the rules does, one line for each rule, in the words of its sentence. The bar
// shows a few of them and the review list shows all, so a signature never covers one unseen.

export type ChangeRow = {
  /** The rule it shows on. */
  pair: AccessPair
  name: string
  /** Its name in a list of names, where Claude goes without saying. */
  short: string
  text: string
  /** It lets more through, or lets the party do more. */
  wider: boolean
  /** What stands behind the names in it. */
  holdings: readonly Holding[]
}

/** Between what is so now and what a change makes it. */
export const ARROW = " → "

/** What a screen reader says for it: it has no good word for an arrow. */
export const ARROW_ALOUD = " to "

/** The words of a change as they are read out. */
export const aloud = (text: string): string =>
  text.replaceAll(ARROW, ARROW_ALOUD)

const minus = (a: readonly AccessHide[], b: readonly AccessHide[]) =>
  a.filter((kind) => !b.includes(kind))

type Side = Pick<AccessDecision, "see" | "hide" | "act" | "when">

/** What a model's place in the order comes to, from the one that asks it least to the most. */
const WHEN_NOW: Readonly<Record<AccessWhen, string>> = {
  fails: "asked only when your Mac’s answer isn’t good enough",
  first: "asked before your Mac",
  only: "asked in place of your Mac",
}

/** When a model is asked, or the usual when it gets too little to be asked at all. */
const askedWhen = ({ see, when = "fails" }: Side): AccessWhen =>
  see < LEAST_TO_ASK ? "fails" : when

/** "nothing → a short summary". `ArrowText` draws it. */
const fromTo = (from: string, to: string): string => `${from}${ARROW}${to}`

/** Only what is different: "nothing → a short summary", "names no longer hidden". */
function differenceWords(
  { party, area, named }: { party: string; area: AccessArea; named: boolean },
  before: Side,
  after: Side,
  reads: boolean
): string[] {
  const words: string[] = []
  if (reads) {
    const is = seeInWords(after.see, area)
    const was = seeInWords(before.see, area)
    if (is !== was) words.push(fromTo(was, is))
    else if (after.see !== before.see)
      words.push(
        after.see > before.see ? "a longer summary" : "a shorter summary"
      )
    if (before.see > 0 && after.see > 0) {
      const shown = minus(before.hide, after.hide)
      const hidden = minus(after.hide, before.hide)
      if (shown.length > 0) words.push(`${hideInWords(shown)} no longer hidden`)
      if (hidden.length > 0) words.push(`${hideInWords(hidden)} hidden too`)
    }
    if (after.see >= LEAST_TO_ASK) {
      const when = askedWhen(after)
      if (when !== askedWhen(before)) words.push(WHEN_NOW[when])
    } else if (
      after.see > 0 &&
      (after.when ?? "fails") !== (before.when ?? "fails")
    )
      words.push("not asked while it gets only a count")
  }
  if (after.act !== before.act)
    words.push(
      after.act === 0
        ? "may change nothing"
        : after.act === 1 && before.act === 0
          ? "may ask to make changes"
          : party === "claude" && area === "todos" && after.act === 2
            ? "changes them without asking"
            : actInWords(party, area, after.act, named)
    )
  return words
}

/** The rules with every group either set has, so that one only one of them has is still named. */
const withAllGroups = (
  saved: GateAccessRules,
  draft: GateAccessRules
): GateAccessRules => ({
  ...draft,
  groups: [
    ...draft.groups,
    ...saved.groups.filter((old) =>
      draft.groups.every((group) => group.id !== old.id)
    ),
  ],
})

/** "Email", or "Email for eido" when it is not about Claude, whom most rules are about. */
const forWhom = (party: string, always: boolean): string =>
  always || party !== "claude" ? ` for ${partyName(party)}` : ""

/** "Garden in email and documents for Claude". */
export function ruleName(
  rules: GateAccessRules,
  { thing, party }: AccessPair,
  areas?: readonly AccessArea[],
  always = true
): string {
  const parts = partsOf(rules, thing)
  const where =
    areas === undefined || areas.length === 0 || parts?.area !== undefined
      ? ""
      : ` in ${areasInWords(areas)}`
  return `${nameOf(rules, thing)}${where}${forWhom(party, always)}`
}

/** "about Garden from Example Nursery", "from email": what a rule is about, in a sentence. */
export function aboutWords(rules: GateAccessRules, thing: string): string {
  const { area, item, topic, who } = partsOf(rules, thing) ?? {}
  if (item !== undefined) return "from this one item"
  const where = area === undefined ? "" : areasInWords([area])
  if (topic === undefined && who === undefined) return `from ${where}`
  return [
    topic === undefined ? "" : `about ${topic.name}`,
    who === undefined ? "" : `from ${midSentence(who)}`,
    where === "" ? "" : `in ${where}`,
  ]
    .filter((part) => part !== "")
    .join(" ")
}

/**
 * What opens where nothing differs for an item this rule alone is about. Another item changes: one
 * that more rules speak of, or that a new name or address brings in.
 */
function openingWords(
  { party, area, after, opens }: AccessChange,
  reads: boolean
): string {
  if (reads && opens.includes("see"))
    return after.see === 0
      ? "other rules let more through now"
      : `${seeInWords(after.see, area)} of more than before`
  if (after.act > mostAct(party, area)) return "may do more there once eido can"
  return after.act === 0
    ? "other rules let it do more now"
    : `${actInWords(party, area, after.act)}, for more than before`
}

/** What always showing a real name, or no longer, does. It holds wherever a name can stand. */
const NAME_WORDS = {
  shown: "their real name always shows, everywhere",
  hidden: "their real name no longer always shows",
} as const

/**
 * Every rule a change shows on, once for each different thing it does there, and every real name
 * that starts or stops to show, which no rule about an area says.
 */
export function changeRows(
  saved: GateAccessRules,
  draft: GateAccessRules,
  changes: readonly AccessChange[]
): ChangeRow[] {
  const known = withAllGroups(saved, draft)
  const reads = new Map(
    partiesOf(saved, draft).map((party) => [party.id, party.reads])
  )
  const found = new Map<
    string,
    { change: AccessChange; words: string; areas: AccessArea[] }
  >()
  const add = (change: AccessChange, words: string) => {
    const { party, thing, area, wider } = change
    const key = JSON.stringify([party, thing, wider, words])
    const same = found.get(key)
    if (same === undefined) found.set(key, { change, words, areas: [area] })
    else same.areas.push(area)
  }
  /** What opens only on paper: eido has no way to do that there, or to be kept from reading. */
  const onPaper: AccessChange[] = []
  const areaChanges = new Map(
    changes
      .filter(({ thing, area }) => thing === areaThing(area))
      .map((change) => [`${change.party} ${change.area}`, change])
  )
  const differenceOf = (change: AccessChange): [string, boolean] => {
    const { party, thing, area, after } = change
    const canRead = reads.get(party) ?? true
    const parts = partsOf(known, thing) ?? {}
    // What only follows its area is told by the area's own line.
    const own = areaChanges.get(`${party} ${area}`)
    const follows =
      own !== undefined &&
      own !== change &&
      after.actFrom !== thing &&
      change.before.actFrom !== thing &&
      own.before.act === change.before.act &&
      own.after.act === after.act
    const before = follows
      ? { ...change.before, act: after.act }
      : change.before
    // What eido has no way to do there is no change, whatever a rule says.
    const most = mostAct(party, area)
    const can = (side: AccessDecision): Side =>
      side.act > most ? { ...side, act: most } : side
    const words = differenceWords(
      { party, area, named: isNamed(parts) },
      can(before),
      can(after),
      canRead
    ).join("; ")
    return [words, follows]
  }
  /**
   * A rule that names no area says of one area what the rule for that area says too, where there is
   * one: the same items, so it is told once, by the line that names the area. Only where it closes, so
   * that no row a passkey is asked for goes.
   */
  const toldByItsArea = (change: AccessChange, words: string): boolean => {
    const { party, thing, area, wider } = change
    const parts = partsOf(known, thing)
    if (wider || parts === undefined) return false
    if (parts.area !== undefined || parts.item !== undefined) return false
    const placed = thingOf({ ...parts, area })
    const own = changes.find(
      (other) =>
        other.name === undefined &&
        !other.wider &&
        other.party === party &&
        other.area === area &&
        other.thing === placed
    )
    if (own === undefined) return false
    const said = differenceOf(own)[0].split("; ")
    return words.split("; ").every((word) => said.includes(word))
  }
  for (const change of changes) {
    if (change.name !== undefined) continue
    const { party, wider, opens } = change
    const canRead = reads.get(party) ?? true
    const [words, follows] = differenceOf(change)
    if (words !== "") {
      if (!toldByItsArea(change, words)) add(change, words)
    } else if (!wider || (follows && opens.length === 0)) continue
    else if (canRead && opens.includes("see"))
      add(change, openingWords(change, true))
    else onPaper.push(change)
  }
  // It takes the passkey all the same, so the rule is told once.
  const told = new Set(
    [...found.values()]
      .filter(({ change }) => change.wider)
      .map(({ change }) => `${change.party} ${change.thing}`)
  )
  for (const change of onPaper)
    if (!told.has(`${change.party} ${change.thing}`))
      add(change, openingWords(change, reads.get(change.party) ?? true))
  const rows = [...found.values()].map(({ change, words, areas }) => {
    const { party, thing, wider } = change
    const pair = { party, thing }
    return {
      pair,
      name: ruleName(known, pair, areas),
      short: ruleName(known, pair, areas, false),
      text: words,
      wider,
      holdings: holdingsOf(known, thing),
    }
  })
  const names = changes.flatMap(({ party, thing, wider, name }) => {
    const pair = { party, thing }
    return name === undefined
      ? []
      : [
          {
            pair,
            name: ruleName(known, pair),
            short: ruleName(known, pair, undefined, false),
            text: NAME_WORDS[name],
            wider,
            holdings: holdingsOf(known, thing),
          },
        ]
  })
  return [...names, ...rows]
}

/** The rules in force that the draft no longer has, by name. */
export function goneRules(
  saved: GateAccessRules,
  draft: GateAccessRules
): string[] {
  const kept = new Set(draft.lines.map((line) => `${line.party} ${line.thing}`))
  return saved.lines
    .filter((line) => !kept.has(`${line.party} ${line.thing}`))
    .map((line) => ruleName(saved, line, undefined, false))
}

/** "Balanced → Open", when the main dial turned. */
export const dialWords = (
  saved: GateAccessRules,
  draft: GateAccessRules
): string | undefined =>
  saved.dial === draft.dial
    ? undefined
    : fromTo(dialNameOf(saved), dialNameOf(draft))

/** The most the bar lists. More go in the one list, which then holds the button. */
export const BAR_ROWS = 3

/**
 * One offer of the newest defaults, as short as the difference from today. A `closed` one gets
 * nothing today, which the head of its list says.
 */
export function offerRow({ party, area, before, after }: AccessOffer): {
  name: string
  text: string
  closed: boolean
} {
  const reads = party !== "eido"
  const closed = reads && before.see <= 0
  const words = differenceWords(
    { party, area, named: false },
    before,
    after,
    reads
  )
  // A summary of the mail is also what eido answers from, and who wrote is who is owed a reply.
  const more =
    !reads || area !== "email" || isModelParty(party)
      ? ""
      : [
          before.see < 30 && after.see >= 30 ? "ask eido questions" : "",
          before.see < 11 && after.see >= 11 ? "see who is owed a reply" : "",
        ]
          .filter((part) => part !== "")
          .join(" and ")
  return {
    name: `${AREA_WORDS[area]}${forWhom(party, false)}`,
    text: [
      closed
        ? words.join("; ").replace(fromTo("nothing", ""), "")
        : words.join("; "),
      more === "" ? "" : `can ${more}`,
    ]
      .filter((part) => part !== "")
      .join("; "),
    closed,
  }
}

/** Who these offers are for, by name: "Claude and Apple’s model". */
export const offeredTo = (
  rules: GateAccessRules,
  offers: readonly AccessOffer[]
): string =>
  listed(
    partiesOf(rules)
      .filter(({ id }) => offers.some(({ party }) => party === id))
      .map(({ name }) => name)
  )

/** What is hidden in every area of these offers, for one line below them. */
export const hiddenInAll = (offers: readonly AccessOffer[]): AccessHide[] =>
  offers.reduce<AccessHide[]>(
    (all, { after }, index) =>
      index === 0
        ? [...after.hide]
        : all.filter((kind) => after.hide.includes(kind)),
    []
  )

/**
 * Said wherever a passkey lets a party outside the Mac have something. Of a model just outside it,
 * only its maker says that it stays, so that one may.
 */
export const leavesMac = (who: string): string =>
  `What ${who} reads ${ACCESS_PARTIES.some(({ name, zone }) => name === who && zone === "near") ? "may leave" : "leaves"} your Mac and can’t be taken back. Hiding can miss something.`

/** The parties off the Mac that these rows let have more, by name: "Claude". */
export function outsideNames(
  rules: GateAccessRules,
  rows: readonly ChangeRow[]
): string | undefined {
  const names = partiesOf(rules)
    .filter(
      (party) =>
        party.zone !== "mac" &&
        rows.some((row) => row.wider && row.pair.party === party.id)
    )
    .map((party) => party.name)
  return names.length === 0 ? undefined : names.join(" and ")
}

/**
 * What a wrong guess does, for a rule about a topic: it is never certain, so the owner sees this
 * beside the rule and not in a tooltip.
 */
export function guessWords(
  rules: GateAccessRules,
  pair: AccessPair,
  area: AccessArea
): string | undefined {
  const parts = partsOf(rules, pair.thing)
  if (parts?.topic === undefined || lineOf(rules, pair) === undefined)
    return undefined
  const here = placeOf(rules, pair.thing, area)
  const level = levelAt(rules, here, pair.party)
  const missed = levelAt(
    rules,
    {
      ...here,
      groups: here.groups.filter((group) => group.id !== parts.topic?.id),
    },
    pair.party
  )
  if (!noWider(level, missed))
    return `A wrong guess would show ${partyName(pair.party)} ${seeInWords(level.see, here.area)} of something else.`
  if (!noWider(missed, level) || level.act < missed.act)
    return "eido can miss some. Those follow the rule for the area."
  return undefined
}

import {
  actInWords,
  areasInWords,
  areaThing,
  AREA_WORDS,
  hideInWords,
  mostAct,
  noWider,
  seeInWords,
  type AccessArea,
  type AccessChange,
  type AccessDecision,
  type AccessHide,
  type AccessOffer,
  type GateAccessRules,
  type GroupChange,
} from "@eido/schemas"
import {
  areasFor,
  dialNameOf,
  levelAt,
  lineOf,
  nameOf,
  partiesOf,
  partsOf,
  placeOf,
  type AccessPair,
} from "@/lib/access/draft"
import { isNamed } from "@/lib/access/sentence"

// What a change of the rules does, one line for each rule, in the words of its sentence. The bar
// shows a few of them and the review list shows all, so a signature never covers one unseen.

export type ChangeRow = {
  /** The rule it shows on. */
  pair: AccessPair
  name: string
  text: string
  /** It lets more through, or lets the party do more. */
  wider: boolean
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

type Side = Pick<AccessDecision, "see" | "hide" | "act">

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
      words.push(after.see > before.see ? "a longer summary" : "a shorter one")
    if (before.see > 0 && after.see > 0) {
      const shown = minus(before.hide, after.hide)
      const hidden = minus(after.hide, before.hide)
      if (shown.length > 0) words.push(`${hideInWords(shown)} no longer hidden`)
      if (hidden.length > 0) words.push(`${hideInWords(hidden)} hidden too`)
    }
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

/** "Email", or "Email for Eido" when it is not about the one party outside the Mac. */
const forWhom = (
  rules: GateAccessRules,
  party: string,
  always: boolean
): string =>
  always || party !== "claude"
    ? ` for ${partiesOf(rules).find((one) => one.id === party)?.name ?? party}`
    : ""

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
  return `${nameOf(rules, thing)}${where}${forWhom(rules, party, always)}`
}

/** Every rule a change shows on, once for each different thing it does there. */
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
  const areaChanges = new Map(
    changes
      .filter(({ thing, area }) => thing === areaThing(area))
      .map((change) => [`${change.party} ${change.area}`, change])
  )
  for (const change of changes) {
    const { party, thing, area, after, wider } = change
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
    if (!areasFor(parts).includes(area)) continue
    // What eido has no way to do there is no change, whatever a rule says.
    const most = mostAct(party, area)
    const can = (side: AccessDecision): Side =>
      side.act > most ? { ...side, act: most } : side
    const words = differenceWords(
      { party, area, named: isNamed(parts) },
      can(before),
      can(after),
      reads.get(party) ?? true
    ).join("; ")
    if (words === "" && (follows || before.act !== after.act)) continue
    const key = JSON.stringify([party, thing, wider, words])
    const same = found.get(key)
    if (same === undefined) found.set(key, { change, words, areas: [area] })
    else same.areas.push(area)
  }
  return [...found.values()].map(({ change, words, areas }) => {
    const { party, thing, area, after, wider } = change
    const pair = { party, thing }
    return {
      pair,
      name: ruleName(known, pair, areas),
      text:
        words !== ""
          ? words
          : // Nothing differs for an item this rule alone is about. Another item changes: one that
            // more rules speak of, or that a new name or address brings in.
            reads.get(party) === false
            ? `${actInWords(party, area, after.act)}, for more than before`
            : `${seeInWords(after.see, area)} of more than before`,
      wider,
    }
  })
}

/** "Ada Moreau: now also other@example.com", so that a signature over a name says who it is. */
export function groupRow({ was, group }: GroupChange): {
  name: string
  text: string
} {
  const more = group.match.filter((entry) => !was.match.includes(entry))
  const gone = was.match.filter((entry) => !group.match.includes(entry))
  return {
    name: was.name,
    text: [
      group.name === was.name ? "" : `now called ${group.name}`,
      group.kind === was.kind ? "" : `now a ${group.kind}`,
      more.length === 0 ? "" : `now also ${more.join(", ")}`,
      gone.length === 0 ? "" : `no longer ${gone.join(", ")}`,
      group.about === was.about
        ? ""
        : group.about === ""
          ? "no longer described"
          : `now about “${group.about}”`,
    ]
      .filter((part) => part !== "")
      .join("; "),
  }
}

/** The rules in force that the draft no longer has, by name. */
export function goneRules(
  saved: GateAccessRules,
  draft: GateAccessRules
): string[] {
  const kept = new Set(draft.lines.map((line) => `${line.party} ${line.thing}`))
  return saved.lines
    .filter((line) => !kept.has(`${line.party} ${line.thing}`))
    .map((line) => ruleName(saved, line))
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

/** One offer of the newest defaults, as short as the difference from today. */
export function offerRow({ party, area, before, after }: AccessOffer): {
  name: string
  text: string
} {
  const reads = party !== "eido"
  const words = differenceWords(
    { party, area, named: false },
    before,
    after,
    reads
  )
  // A summary of the mail is also what eido answers from, and who wrote is who is owed a reply.
  const more =
    !reads || area !== "email"
      ? ""
      : [
          before.see < 30 && after.see >= 30 ? "answers its questions" : "",
          before.see < 11 && after.see >= 11 ? "says who’s owed a reply" : "",
        ]
          .filter((part) => part !== "")
          .join(" and ")
  return {
    name:
      party === "claude" ? AREA_WORDS[area] : `${AREA_WORDS[area]} for Eido`,
    text: `${words.join("; ")}${more === "" ? "" : `. eido also ${more}`}`,
  }
}

/** What is hidden in every area of these offers, for one line below them. */
export const hiddenInAll = (offers: readonly AccessOffer[]): AccessHide[] =>
  offers.reduce<AccessHide[]>(
    (all, { after }, index) =>
      index === 0
        ? [...after.hide]
        : all.filter((kind) => after.hide.includes(kind)),
    []
  )

/** Said wherever a passkey lets a party outside the Mac have something. */
export const leavesMac = (who: string): string =>
  `What ${who} reads leaves your Mac and can’t be taken back. Hiding works well, not perfectly.`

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
  const name = partiesOf(rules).find((one) => one.id === pair.party)?.name
  if (!noWider(level, missed))
    return `A wrong guess would show ${name ?? pair.party} ${seeInWords(level.see, here.area)} of something else.`
  if (!noWider(missed, level) || level.act < missed.act)
    return "eido can miss one. What it misses follows the rule for the area."
  return undefined
}

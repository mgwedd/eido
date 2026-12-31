import type {
  AccessArea,
  AccessHide,
  AccessWhen,
  EmailRepliesChoice,
  GateAccessGroup,
} from "../generated/types"
import { groupAreas, parseThing } from "./decide"
import {
  ACCESS_AREAS,
  ACCESS_HIDES,
  ACCESS_PARTIES,
  isModelParty,
  LEAST_TO_ASK,
  mostAct,
  SENDER_KINDS,
} from "./model"
import type { AccessAct, AccessLevel } from "./model"
import { seeZone } from "./view"

// The one set of words for access rules, so the graph, the card, the settings page and Activity
// say the same thing. A rule's sentence has the words; everything shorter is a piece of it.

export const AREA_WORDS: Readonly<Record<AccessArea, string>> = {
  email: "Email",
  texts: "Texts",
  money: "Money",
  docs: "Documents",
  calendar: "Calendar",
  todos: "To-dos",
  memories: "Memories",
}

export const HIDE_WORDS: Readonly<Record<AccessHide, string>> = {
  numbers: "Account numbers",
  sensitive: "Sensitive subjects",
  contact: "Contact details",
  amounts: "Amounts",
  people: "Names",
  when: "Places and dates",
}

const capital = (words: string): string =>
  words.charAt(0).toUpperCase() + words.slice(1)

/** "a, b and c". One that has an "and" of its own ends the list with it: "a, b and c". */
function listInWords(items: readonly string[]): string {
  const last = items.at(-1) ?? ""
  if (items.length < 2) return last
  const joined = last.includes(" and ") ? ", " : " and "
  return `${items.slice(0, -1).join(", ")}${joined}${last}`
}

/** When eido asks an AI model outside it, as a choice. */
export const WHEN_WORDS: Readonly<Record<AccessWhen, string>> = {
  fails: "Only when my Mac’s answer isn’t good enough",
  first: "Before my Mac, which answers if it can’t",
  only: "In place of my Mac, even if it can’t answer",
}

/** "account numbers and names", most harmful first. */
export const hideInWords = (hide: readonly AccessHide[]): string =>
  listInWords(
    ACCESS_HIDES.filter((kind) => hide.includes(kind)).map((kind) =>
      HIDE_WORDS[kind].toLowerCase()
    )
  )

const ABOUT_IN_WORDS: Readonly<Record<AccessArea, string>> = {
  email: "who, when and the subject",
  // A conversation has no subject, so the model on the Mac writes a line about it.
  texts: "who, when and the gist",
  money: "who, when and the subject",
  docs: "who, when and the title",
  calendar: "who, when and the title",
  todos: "who, when and the title",
  // The owner said it themselves, and the model on the Mac writes the words.
  memories: "the date and a few words",
}

/** How much gets through, as a rule's sentence says it. Some areas have words of their own. */
export function seeInWords(see: number, area?: AccessArea): string {
  switch (seeZone(see)) {
    case "nothing":
      return "nothing"
    case "count":
      return "only a count"
    case "who":
      return "only who and when"
    case "about":
      return ABOUT_IN_WORDS[area ?? "email"]
    case "summary":
      return see < 55 ? "a short summary" : see < 80 ? "a summary" : "most"
    case "every":
      return "every word"
  }
}

export const seeWords = (see: number, area?: AccessArea): string =>
  capital(seeInWords(see, area))

type Unasked = { does: string; tip: string }

const LOOKS_PRIVATE =
  "What you didn’t ask for, or what looks private, waits too."

/**
 * What each party does without asking where the rules let it, area by area. It has to say what
 * `KIND_ACCESS` and the gate's email checks do, and nothing less.
 */
const UNASKED: Readonly<
  Record<string, Readonly<Partial<Record<AccessArea, Unasked>>>>
> = {
  claude: {
    email: {
      does: "sends without asking to businesses you’ve emailed before, and asks for the rest",
      tip: "At most 10 emails a day, to 5 people each. Links, secrets, and words about money, contracts, taxes, law or health always ask.",
    },
    todos: {
      does: "changes to-dos without asking, and asks before it changes a reminder",
      tip: "What eido did shows the changes together, with one Undo.",
    },
  },
  eido: {
    email: {
      does: "drafts, labels, archives and marks read without asking, and asks for the rest",
      tip: LOOKS_PRIVATE,
    },
    calendar: {
      does: "changes events that are only yours without asking, and asks for the rest",
      tip: LOOKS_PRIVATE,
    },
    docs: {
      does: "creates, renames and moves files without asking, and asks for the rest",
      tip: LOOKS_PRIVATE,
    },
    todos: {
      does: "adds to-dos without asking, and asks for the rest",
      tip: LOOKS_PRIVATE,
    },
  },
}

const unaskedIn = (party: string, area: AccessArea | undefined) =>
  area !== undefined && Object.hasOwn(UNASKED, party)
    ? UNASKED[party]?.[area]
    : undefined

/** What a party may do, as a rule's sentence says it. `named`: the rule is for one person or company. */
export function actInWords(
  party: string,
  area: AccessArea | undefined,
  act: AccessAct,
  named = false
): string {
  if (act === 0) return "change nothing"
  if (act === 1) return "asks before every change"
  if (named && party !== "eido" && area === "email")
    return "sends to them without asking, and asks for the rest"
  return (
    unaskedIn(party, area)?.does ??
    "makes some changes without asking, and asks for the rest"
  )
}

/** The limits of what runs without asking, for a tooltip. */
export const actTip = (
  party: string,
  area: AccessArea | undefined
): string | undefined => unaskedIn(party, area)?.tip

export const actWords = (
  party: string,
  area: AccessArea | undefined,
  act: AccessAct,
  named = false
): string => capital(actInWords(party, area, act, named))

const ACT_SHORT = ["nothing", "asks first", "some without asking"] as const

/** What a party may do in two or three words, beside a sentence that says it in full. */
export const actShort = (act: AccessAct): string => capital(ACT_SHORT[act])

/** What a party gets and may do in a few words, for a node on the graph. */
export function levelWords(
  level: { see: number; act: AccessAct },
  area?: AccessArea
): string {
  const act = level.act === 0 ? "" : ACT_SHORT[level.act]
  return [seeWords(level.see, area), act]
    .filter((part) => part !== "")
    .join(" · ")
}

/**
 * The same for a small node, whose line already draws how much gets through and the stop where it
 * asks. What runs unasked comes first, so that it is not what a narrow node cuts off.
 */
export function shortLevelWords(level: {
  see: number
  act: AccessAct
}): string {
  const see = ((): string => {
    switch (seeZone(level.see)) {
      case "nothing":
        return "Nothing"
      case "count":
        return "Count"
      case "who":
        return "Who and when"
      case "about":
        return "Who, when, what"
      case "summary":
        return level.see < 55
          ? "Short summary"
          : level.see < 80
            ? "Summary"
            : "Most"
      case "every":
        return "Every word"
    }
  })()
  if (level.see <= 0)
    return ["Nothing", "Asks", "Some unasked"][level.act] ?? see
  return level.act === 2 ? `Some unasked · ${see.toLowerCase()}` : see
}

/** The areas a group can count in at all: for a topic, every one it could be looked for in. */
export const possibleAreas = (
  group: Pick<GateAccessGroup, "kind" | "match">
): readonly AccessArea[] =>
  group.kind === "topic" ? ACCESS_AREAS : groupAreas({ ...group, areas: [] })

/** Whether eido can know who anything is from there. Nobody sends a to-do. */
const hasSenders = (area: AccessArea): boolean =>
  [
    { kind: "person" as const, match: [] },
    ...SENDER_KINDS.map(({ id }) => ({ kind: "sender" as const, match: [id] })),
  ].some((group) => possibleAreas(group).includes(area))

/** What the owner can change in a rule's sentence. */
export type RuleBlank =
  "party" | "see" | "area" | "topic" | "who" | "hide" | "act" | "when"

/** One stretch of a rule's sentence. A blank left empty says that it means any. */
export type RulePart =
  { text: string } | { blank: RuleBlank; text: string; empty?: true }

const AREA_IN_WORDS: Readonly<Record<AccessArea, string>> = {
  email: "email",
  texts: "texts",
  money: "money",
  docs: "documents",
  calendar: "the calendar",
  todos: "to-dos",
  memories: "memories",
}

/** Every area, or the ones a rule counts in, by name: "email and documents". */
export function areasInWords(areas: readonly AccessArea[]): string {
  if (areas.length === ACCESS_AREAS.length) return "anything"
  // Where a new topic starts out.
  if (areas.length === ACCESS_AREAS.length - 1 && !areas.includes("memories"))
    return "anything but memories"
  return listInWords(areas.map((area) => AREA_IN_WORDS[area]))
}

/** Where a rule that names no area counts: only where each of its groups does. */
function areasNamed(
  groups: readonly GateAccessGroup[]
): Extract<RulePart, { blank: RuleBlank }> {
  const all = (of: (group: GateAccessGroup) => readonly AccessArea[]) =>
    ACCESS_AREAS.filter((area) =>
      groups.every((group) => of(group).includes(area))
    )
  const areas = all(groupAreas)
  return {
    blank: "area",
    text: areas.length === 0 ? "nowhere yet" : areasInWords(areas),
    ...(areas.length === all(possibleAreas).length
      ? { empty: true as const }
      : {}),
  }
}

/** A kind of sender reads on from the words before it. */
const midSentence = (group: GateAccessGroup): string =>
  group.kind === "sender"
    ? group.name.replace(/^\p{Lu}(?=\p{Ll})/u, (letter) => letter.toLowerCase())
    : group.name

/**
 * What decided, for a line of the log: a rule by what it is drawn from, never by what it says. The
 * log names no single item, so a rule for one is `item:` and its area. `groups` is what the owner
 * has now, and the rule may be older.
 */
export function thingWords(
  thing: string,
  groups: readonly GateAccessGroup[]
): string {
  if (thing === "dial") return "the main dial"
  const parsed = parseThing(thing.replace(/^(item:[a-z]+)$/, "$1:"))
  if (parsed === undefined || parsed.kind === "conversation")
    return "an earlier rule"
  const where = parsed.area === undefined ? "" : AREA_IN_WORDS[parsed.area]
  if (parsed.kind === "area") return `your rule for ${where}`
  if (parsed.kind === "item") return `your rule for one item in ${where}`
  const named = parsed.ids.map((id) => groups.find((group) => group.id === id))
  const [topic, who] = [true, false].map((is) =>
    named.find(
      (group) => group !== undefined && (group.kind === "topic") === is
    )
  )
  if (named.includes(undefined)) return "an earlier rule"
  const name = [topic?.name, who === undefined ? undefined : midSentence(who)]
    .filter((part) => part !== undefined)
    .join(" from ")
  return `your rule for ${name}${where === "" ? "" : ` in ${where}`}`
}

/**
 * A rule as one sentence with blanks, the same for a default, a line the owner drew and an
 * exception (ADR 0023). A topic reads "that looks to be about", because it is a guess; a sender
 * reads "from", because it is a fact. A rule that names no area says which ones it counts in.
 */
export function ruleSentence(
  rule: { party: string; thing: string } & AccessLevel,
  groups: readonly GateAccessGroup[]
): RulePart[] {
  const thing = parseThing(rule.thing)
  const party = ACCESS_PARTIES.find(({ id }) => id === rule.party) ?? undefined
  const known =
    thing?.kind === "group"
      ? groups.filter((group) => thing.ids.includes(group.id))
      : []
  const counts =
    thing?.area === undefined
      ? ACCESS_AREAS.filter((area) =>
          known.every((group) => groupAreas(group).includes(area))
        )
      : [thing.area]
  const [one, ...others] = counts
  // With one area there are words for it alone.
  const only = others.length === 0 ? one : undefined
  const parts: RulePart[] = [
    { blank: "party", text: party?.name ?? rule.party },
  ]
  if (party?.reads !== false)
    parts.push(
      { text: " gets " },
      { blank: "see", text: seeInWords(rule.see, only) },
      { text: seeZone(rule.see) === "nothing" ? " from " : " of " }
    )
  else parts.push({ text: " works on " })
  parts.push(
    thing?.area === undefined
      ? areasNamed(known)
      : { blank: "area", text: AREA_IN_WORDS[thing.area] }
  )
  const topic = known.find((group) => group.kind === "topic")
  const who = known.find((group) => group.kind !== "topic")
  if (thing?.kind === "item") parts.push({ text: ", for this one item only" })
  else {
    parts.push(
      { text: topic === undefined ? " about " : " that looks to be about " },
      topic === undefined
        ? { blank: "topic", text: "any topic", empty: true }
        : { blank: "topic", text: topic.name }
    )
    if (who !== undefined)
      parts.push(
        { text: " from " },
        {
          blank: "who",
          text: midSentence(who),
        }
      )
    else if (counts.length === 0 || counts.some(hasSenders))
      parts.push(
        { text: " from " },
        { blank: "who", text: "anyone", empty: true }
      )
  }
  if (party?.reads !== false && rule.see > 0)
    parts.push(
      { text: ", with " },
      {
        blank: "hide",
        text: rule.hide.length === 0 ? "nothing else" : hideInWords(rule.hide),
        ...(rule.hide.length === 0 ? { empty: true as const } : {}),
      },
      { text: " hidden" }
    )
  const acts = counts.filter((area) => mostAct(rule.party, area) > 0)
  if (isModelParty(rule.party)) {
    // A count answers nothing, so a model that gets no more is never asked, whatever its line says.
    if (rule.see > 0 && rule.see < LEAST_TO_ASK)
      parts.push({ text: ", and eido doesn’t ask it" })
    else if (rule.see > 0)
      parts.push(
        { text: ", and eido asks it " },
        {
          blank: "when",
          text: {
            fails: "only when my Mac’s answer isn’t good enough",
            first: "before my Mac, which answers if it can’t",
            only: "in place of my Mac",
          }[rule.when ?? "fails"],
        }
      )
  } else if (acts.length > 0)
    parts.push(
      { text: rule.act === 0 ? ", and may " : ", and " },
      {
        blank: "act",
        text: actInWords(
          rule.party,
          acts.length === 1 ? acts[0] : undefined,
          rule.act,
          who?.kind === "person" || who?.kind === "company"
        ),
      }
    )
  return [...parts, { text: "." }]
}

/**
 * What a party gets of the replies to one email, in the words of a rule's sentence: "Claude gets a
 * short summary of the replies, for 30 days after it is sent, with amounts hidden."
 */
export function repliesSentence(
  party: string,
  { see, hide }: Pick<EmailRepliesChoice, "see" | "hide">,
  time: string
): string {
  const name = ACCESS_PARTIES.find(({ id }) => id === party)?.name ?? party
  const gets = `${name} gets ${seeInWords(see, "email")}`
  if (seeZone(see) === "nothing") return `${gets} from the replies.`
  const hidden =
    seeZone(see) === "count" || hide.length === 0
      ? ""
      : `, with ${hideInWords(hide)} hidden`
  return `${gets} of the replies, ${time}${hidden}.`
}

export const sentenceText = (parts: readonly RulePart[]): string =>
  parts.map((part) => part.text).join("")

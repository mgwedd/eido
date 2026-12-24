import type {
  AccessArea,
  AccessHide,
  GateAccessGroup,
} from "../generated/types"
import { parseThing } from "./decide"
import { ACCESS_DIAL, ACCESS_HIDES, ACCESS_PARTIES, mostAct } from "./model"
import type { AccessAct, AccessLevel } from "./model"
import { seeZone } from "./view"

// The one set of words for access rules, so the graph, the card, the settings page and Activity
// say the same thing.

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
  numbers: "Numbers",
  sensitive: "Sensitive subjects",
  contact: "Contact details",
  amounts: "Amounts",
  people: "People",
  when: "Places and dates",
}

export const ACT_WORDS: Readonly<Record<AccessAct, string>> = {
  0: "Look only",
  1: "Asks you every time",
  2: "Asks when it matters",
}

export function seeWords(see: number): string {
  switch (seeZone(see)) {
    case "nothing":
      return "Nothing"
    case "count":
      return "Only that something’s there"
    case "who":
      return "Who and when"
    case "about":
      return "What it’s about"
    case "every":
      return "Every word"
    case "summary":
      return see < 55
        ? "A short summary"
        : see < 80
          ? "A summary"
          : "Most of it"
  }
}

export function hideWords(hide: readonly AccessHide[]): string {
  const [only] = hide
  if (only === undefined) return "Nothing"
  if (hide.length === ACCESS_HIDES.length) return "All six kinds"
  return hide.length === 1 ? HIDE_WORDS[only] : `${String(hide.length)} kinds`
}

/** A level in a few words, for a node on the graph. */
export function levelWords(level: { see: number; act: AccessAct }): string {
  const see = {
    nothing: "",
    count: "A count",
    who: "Who, when",
    about: "What about",
    summary: level.see >= 80 ? "Most of it" : "Summary",
    every: "Every word",
  }[seeZone(level.see)]
  const act = ["", "asks", "asks if it matters"][level.act] ?? ""
  return [see, act].filter((part) => part !== "").join(" · ") || "Nothing"
}

export const dialName = (dial: number): string =>
  ACCESS_DIAL[dial]?.name ?? "Closed"

/** What the owner can change in a rule's sentence. */
export type RuleBlank =
  "party" | "see" | "area" | "topic" | "who" | "hide" | "act"

/** One stretch of a rule's sentence. A blank left empty says that it means any. */
export type RulePart =
  { text: string } | { blank: RuleBlank; text: string; empty?: true }

const HIDE_IN_WORDS: Readonly<Record<AccessHide, string>> = {
  numbers: "account and other numbers",
  sensitive: "sensitive subjects",
  contact: "contact details",
  amounts: "amounts",
  people: "names",
  when: "places and dates",
}

const SEE_IN_WORDS = {
  nothing: "nothing",
  count: "only a count",
  who: "only who and when",
  about: "who, when and the subject",
  every: "every word",
} as const

function seeInWords(see: number): string {
  const zone = seeZone(see)
  if (zone !== "summary") return SEE_IN_WORDS[zone]
  return see < 55 ? "a short summary" : see < 80 ? "a summary" : "most"
}

const AREA_IN_WORDS: Readonly<Record<AccessArea, string>> = {
  email: "email",
  texts: "texts",
  money: "money",
  docs: "documents",
  calendar: "the calendar",
  todos: "to-dos",
  memories: "memories",
}

function listInWords(items: readonly string[]): string {
  const last = items.at(-1) ?? ""
  return items.length < 2
    ? last
    : `${items.slice(0, -1).join(", ")} and ${last}`
}

/**
 * A rule as one sentence with blanks, the same for a default, a line the owner drew and an
 * exception (ADR 0023). A topic reads "that looks to be about", because it is a guess; a sender
 * reads "from", because it is a fact.
 */
export function ruleSentence(
  rule: { party: string; thing: string } & AccessLevel,
  groups: readonly GateAccessGroup[]
): RulePart[] {
  const thing = parseThing(rule.thing)
  const party = ACCESS_PARTIES.find(({ id }) => id === rule.party) ?? undefined
  const parts: RulePart[] = [
    { blank: "party", text: party?.name ?? rule.party },
  ]
  if (party?.reads !== false)
    parts.push(
      { text: " gets " },
      { blank: "see", text: seeInWords(rule.see) },
      { text: seeZone(rule.see) === "nothing" ? " from " : " of " }
    )
  else parts.push({ text: " works on " })
  const area = thing?.area
  parts.push(
    area === undefined
      ? { blank: "area", text: "anything", empty: true }
      : { blank: "area", text: AREA_IN_WORDS[area] }
  )
  const named = (topic: boolean) =>
    thing?.kind === "group"
      ? groups.find(
          (group) =>
            thing.ids.includes(group.id) && (group.kind === "topic") === topic
        )
      : undefined
  const topic = named(true)
  const who = named(false)
  if (thing?.kind === "item") parts.push({ text: ", for this one item only" })
  else {
    parts.push(
      { text: topic === undefined ? " about " : " that looks to be about " },
      topic === undefined
        ? { blank: "topic", text: "any topic", empty: true }
        : { blank: "topic", text: topic.name },
      { text: " from " },
      who === undefined
        ? { blank: "who", text: "anyone", empty: true }
        : {
            blank: "who",
            text:
              who.kind === "sender"
                ? who.name.replace(/^\p{Lu}(?=\p{Ll})/u, (letter) =>
                    letter.toLowerCase()
                  )
                : who.name,
          }
    )
  }
  if (party?.reads !== false && rule.see > 0)
    parts.push(
      { text: ", with " },
      {
        blank: "hide",
        text:
          rule.hide.length === 0
            ? "nothing else"
            : listInWords(
                ACCESS_HIDES.filter((hide) => rule.hide.includes(hide)).map(
                  (hide) => HIDE_IN_WORDS[hide]
                )
              ),
        ...(rule.hide.length === 0 ? { empty: true as const } : {}),
      },
      { text: " hidden" }
    )
  if (area === undefined || mostAct(rule.party, area) > 0)
    parts.push(
      { text: rule.act === 0 ? ", and may " : ", and " },
      {
        blank: "act",
        text: {
          0: "change nothing",
          1: "asks before every change",
          2: "asks only when a change matters",
        }[rule.act],
      }
    )
  return [...parts, { text: "." }]
}

export const sentenceText = (parts: readonly RulePart[]): string =>
  parts.map((part) => part.text).join("")

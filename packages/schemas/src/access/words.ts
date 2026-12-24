import type { AccessArea, AccessHide } from "../generated/types"
import { ACCESS_DIAL, ACCESS_HIDES } from "./model"
import type { AccessAct } from "./model"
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

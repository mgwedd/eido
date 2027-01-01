import type { AccessHide, GateAccessRules } from "../generated/types"
import { escapeRegex } from "./exact"
import { maskText, maskedText, onlyNames, sensitiveText } from "./mask"
import type {
  AccessSegment,
  MaskOptions,
  PeopleOptions,
  SensitiveWords,
} from "./mask"
import { listedName } from "./people"
import type { KnownPerson } from "./people"

// What a reader gets of one item at a point on the scale (ADR 0023). `see` runs from 0 to 100 and
// passes through zones that hold different things; inside "a summary" it is truly continuous,
// because it sets how long the summary may be.

export type SeeZone =
  "nothing" | "count" | "who" | "about" | "summary" | "every"

export function seeZone(see: number): SeeZone {
  if (see <= 0) return "nothing"
  if (see <= 10) return "count"
  if (see <= 20) return "who"
  if (see < 30) return "about"
  return see < 96 ? "summary" : "every"
}

/** Whether a reader gets an item's date. What is only known to be there has none. */
export const datesShown = ({
  see,
  hide,
}: {
  see: number
  hide: readonly AccessHide[]
}): boolean => {
  const zone = seeZone(see)
  return zone !== "nothing" && zone !== "count" && !hide.includes("when")
}

/**
 * Whom an item is from or with where people are hidden: a listed one by name, and anyone else by
 * what stands for them. An address alone never shows, and neither does who it says it is from when
 * eido is sure of nobody.
 */
export const whoShown = (
  layers: readonly GateAccessRules[],
  people: readonly (KnownPerson & { who?: true })[],
  standFor?: (person: KnownPerson) => string
): AccessSegment[] => {
  const segments = people
    .filter(({ who }) => who === true)
    .flatMap(({ address, name }, i): AccessSegment[] => {
      const person = { address, name }
      const shown = listedName(layers, person)
      const as = shown === undefined ? standFor?.(person) : undefined
      return [
        ...(i === 0 ? [] : [{ text: ", " }]),
        shown === undefined
          ? { hidden: "people", ...(as === undefined ? {} : { as }) }
          : { text: shown },
      ]
    })
  return segments.length === 0 ? [{ hidden: "people" }] : segments
}

const SHORTEST = 80
const LONGEST = 4_000

/** The most characters a summary may have at this point on the scale, for a text this long. */
export function summaryCap(see: number, length: number): number {
  if (seeZone(see) !== "summary") return 0
  return Math.min(
    LONGEST,
    Math.max(SHORTEST, Math.round((length * (see - 15)) / 90))
  )
}

export type AccessItem = {
  id: string
  /** Who it is from or with, as eido shows it. */
  who?: string
  /** What stands in the place of `who` where people are hidden (ADR 0025). */
  whoAs?: readonly AccessSegment[]
  /** Every name eido knows on it, for hiding them in the text. */
  names?: readonly string[]
  when?: string
  /** Where it is. Nobody is shown it by itself: it is what is taken out of its words with its time. */
  place?: string
  /** Its subject or title. */
  about?: string
  /**
   * The text it answers, which is never shown: "What is the gate code?" over a bare number is what
   * says that the number is one.
   */
  answers?: string
  /** Its whole text, and a summary of it within `summaryCap`. */
  text?: string
  summary?: string
  /** How long the whole text is, when only its summary is here. */
  length?: number
  /** The model on the Mac marked it as sensitive. */
  sensitive?: boolean
}

export type AccessItemView = {
  id: string
  who?: AccessSegment[]
  when?: AccessSegment[]
  about?: AccessSegment[]
  text?: AccessSegment[]
  summarized?: true
  /** The owner hides sensitive subjects and this is one: only that it is there. */
  withheld?: true
}

/** A date or a time as eido stores one: what `when` in gate-outside-request.schema.json takes. */
const DATE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/

/** The longest place that is looked for: what `place` in gate-outside-request.schema.json takes. */
export const MOST_PLACE = 1_000
/** A shorter line of a place can be any word. */
const PLACE_LINE = 4
/** Scripts that write no space between words, so a place there has no end to look for. */
const UNSPACED =
  /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmr}\p{scx=Mymr}]/u

/**
 * An event's words without its place, however its spaces and lines stand there, or a whole line of
 * it. Part of a line, or the place in other words, stays: finding it is a best effort. One longer than
 * `MOST_PLACE` takes too long to look for, so nothing is told of a text that may hold it.
 */
export function withoutPlace(text: string, place: string): string {
  if (place.length > MOST_PLACE)
    return text.trim() === "" ? text : maskedText([{ hidden: "when" }])
  const lines = place.split(/[\r\n]+/u)
  const alone =
    lines.length > 1
      ? new Set(lines.filter((line) => line.trim().length >= PLACE_LINE))
      : []
  return [place, ...alone].reduce((rest, one) => {
    const words = one.split(/\s+/u).filter((word) => word !== "")
    const [first = "", last = first] = [words[0], words.at(-1)]
    if (first === "") return rest
    const before = UNSPACED.test([...first][0] ?? "")
      ? ""
      : "(?<![\\p{L}\\p{N}])"
    const after = UNSPACED.test([...last].at(-1) ?? "")
      ? ""
      : "(?![\\p{L}\\p{N}])"
    return rest.replace(
      new RegExp(before + words.map(escapeRegex).join("\\s+") + after, "giu"),
      maskedText([{ hidden: "when" }])
    )
  }, text)
}

/** Who an item is from or with where people are hidden: a name that shows can still hold a number. */
function whoHidden(
  { who = "", whoAs }: AccessItem,
  options: MaskOptions
): AccessSegment[] {
  // An AI model gets one of its own for this question, whoever it is.
  if (options.standIn !== undefined)
    return [{ text: options.standIn("name", who) }]
  const rest: MaskOptions = {
    ...options,
    hide: options.hide.filter((kind) => kind !== "people"),
    standFor: () => undefined,
  }
  return (whoAs ?? onlyNames(who, options.shown ?? [])).flatMap((segment) =>
    "text" in segment ? maskText(segment.text, rest) : segment
  )
}

/** The first `most` characters. Cut after masking: what tells that a number is a code may be last. */
function cut(segments: readonly AccessSegment[], most: number) {
  const kept: AccessSegment[] = []
  let left = most
  for (const segment of segments) {
    if (left <= 0) break
    if ("hidden" in segment) {
      kept.push(segment)
      continue
    }
    kept.push({ text: segment.text.slice(0, left) })
    left -= segment.text.length
  }
  return kept
}

/** One item as a reader gets it; undefined when it gets nothing, `count` when only that it is there. */
export function viewItem(
  item: AccessItem,
  level: { see: number; hide: readonly AccessHide[] },
  words: SensitiveWords &
    PeopleOptions &
    Pick<MaskOptions, "given" | "standIn" | "secretsFirst">
): AccessItemView | "count" | undefined {
  const zone = seeZone(level.see)
  if (zone === "nothing") return undefined
  if (zone === "count") return "count"
  const names = [
    ...(item.names ?? []),
    ...(item.who === undefined ? [] : [item.who]),
  ]
  // A password that only one part gives away is hidden in all of them.
  const { who = "", about = "", answers = "" } = item
  const options: MaskOptions = {
    hide: level.hide,
    names,
    ...words,
    item: [
      { text: who },
      { text: about, under: who },
      {
        text: item.text ?? item.summary ?? "",
        under: `${who}\n${about}\n${answers}`,
      },
    ],
  }
  // `when` stands for dates and places.
  const { place = "" } = item
  /** A password goes first: with a place taken out of it, nobody could tell the rest for one. */
  const shown = (text: string, part: MaskOptions): AccessSegment[] => {
    const kept = level.hide.includes("when") ? withoutPlace(text, place) : text
    return maskText(
      kept === text
        ? text
        : withoutPlace(
            maskedText(maskText(text, { ...part, hide: [] })),
            place
          ),
      part
    )
  }
  if (
    level.hide.includes("sensitive") &&
    (item.sensitive === true ||
      [item.who, item.about].some(
        (text) => text !== undefined && sensitiveText(text, words)
      ))
  )
    return { id: item.id, withheld: true }
  const view: AccessItemView = { id: item.id }
  if (item.who !== undefined)
    view.who = level.hide.includes("people")
      ? whoHidden(item, options)
      : maskText(item.who, options)
  // It is shown as it is, so it may be nothing but a date.
  if (item.when !== undefined && DATE.test(item.when))
    view.when = level.hide.includes("when")
      ? [{ hidden: "when" }]
      : [{ text: item.when }]
  if (zone === "who") return view
  // A part stands under the ones above it, and any of them can say that a number is a code.
  const under = (...above: (string | undefined)[]): MaskOptions => ({
    ...options,
    under: above.flatMap((text) => text ?? []).join("\n"),
  })
  if (item.about !== undefined) view.about = shown(item.about, under(item.who))
  if (zone === "about") return view
  const body = under(item.who, item.about, item.answers)
  if (zone === "every") {
    if (item.text !== undefined) view.text = shown(item.text, body)
    return view
  }
  if (item.summary !== undefined) {
    const cap = summaryCap(
      level.see,
      item.length ?? (item.text ?? item.summary).length
    )
    view.text = cut(shown(item.summary, body), cap)
    view.summarized = true
  }
  return view
}

/** The view as plain strings, the shape that leaves the Mac. */
export function plainView(
  view: AccessItemView
): Record<string, string | boolean> {
  return Object.fromEntries(
    Object.entries(view).map(([key, value]) => [
      key,
      Array.isArray(value) ? maskedText(value) : value,
    ])
  )
}

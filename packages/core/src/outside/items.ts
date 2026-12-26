import {
  HIDDEN,
  MOST_PLACE,
  seeZone,
  summaryCap,
  withoutGiven,
  withoutPlace,
} from "@eido/schemas"
import type {
  AccessDecision,
  AccessTopicMatches,
  GateOutsideRequest,
  SensitiveWords,
} from "@eido/schemas"
import { factsOf } from "../access/facts"
import { localDateTime } from "../brief/local-time"
import { TOPIC_LINE, summaryLength } from "../access/summary"
import { MAX_ABOUT, breathe } from "../access/text"
import { ALL_DAY, wordsWithoutPlace } from "../access/units"
import type { AccessUnit } from "../access/units"
import { matchingPassages } from "../ask/passages"
import type { OutsideSource } from "../ask/types"
import { bytes, detailsOf, shorten } from "./shorten"
import type { Hiding } from "./shorten"

// The items one AI outside eido is handed for one question (ADR 0012): as much of each as its rule
// shows and the prompt has room for. The room is shared, so one long mail does not push out the
// rest, and every item says whether it holds as much as the Mac's own prompt would.

/** The schema's limits on one request. */
const MOST_ITEMS = 20
const MAX_TEXT = 16_000
const MAX_SUMMARY = 4_000
const MAX_WHO = 300
/** What an item's own lines take besides who, what about and its text. */
const ITEM_BYTES = 250
/** Less of a long text than this says nothing. */
const LEAST_TEXT = 200
/** What the schema takes for `when`. Anything else would have the gate refuse the whole question. */
const DATE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/

type Item = GateOutsideRequest["items"][number]

/** One item the Mac found, with every source of the Mac's that is part of it. */
export interface FoundUnit {
  unit: AccessUnit
  /** The first one names the item. */
  sources: [OutsideSource, ...OutsideSource[]]
}

/** One item a reader may have some of. */
export interface OpenedUnit extends FoundUnit {
  matches: AccessTopicMatches
  sensitive: boolean
  level: AccessDecision
}

export interface MadeItem {
  item: Item
  /** How many of the Mac's sources it stands for. */
  sources: number
  /** The reader has every word of it, with nothing taken out. */
  whole: boolean
  /** It holds no less than the Mac's own prompt would, as far as the rule lets it. */
  complete: boolean
}

/** The item without the passwords and codes that anything sent along with it gives away. */
export function withoutGivenIn(
  made: MadeItem,
  given: readonly string[]
): MadeItem {
  const item = { ...made.item }
  let changed = false
  for (const part of ["who", "about", "place", "text", "summary"] as const) {
    const whole = item[part]
    if (whole === undefined) continue
    const kept = withoutGiven(whole, given)
    if (kept === whole) continue
    item[part] = kept
    changed = true
  }
  return changed ? { ...made, whole: false, item } : made
}

/** The item without them before anything is taken from it, so that none is left in part. */
export function withoutGivenOf(
  unit: AccessUnit,
  given: readonly string[]
): AccessUnit {
  const clean = { ...unit }
  let changed = false
  for (const part of ["who", "about", "place", "text"] as const) {
    const whole = unit[part]
    if (whole === undefined) continue
    const kept = withoutGiven(whole, given)
    if (kept === whole) continue
    clean[part] = kept
    changed = true
  }
  return changed ? clean : unit
}

/** Its title, without its place where that is hidden. */
const titleOf = (
  { about, place }: AccessUnit,
  { hide }: AccessDecision
): string | undefined =>
  about === undefined || place === undefined || !hide.includes("when")
    ? about
    : withoutPlace(about, place)

/** "2030-01-08T04:00:00", without its offset. */
const CLOCK_LENGTH = 19
/** A moment as eido stores one, in UTC. A date alone, or one with an offset, is as it was written. */
const MOMENT = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z/gu

/**
 * The item with its own dates and times on the owner's clock, so that a reader says the hour the
 * owner would. They have no offset, since that says where the owner is. What the item's words say
 * stays, and so do the bounds of an all-day event: their dates are what counts.
 */
function onOwnersClock(unit: AccessUnit, timezone: string): AccessUnit {
  const { when, facts, text } = unit
  if (facts?.endsWith(ALL_DAY) === true) return unit
  const shown = (value: string): string =>
    value.replace(MOMENT, (moment) => {
      const at = new Date(moment)
      return Number.isNaN(at.getTime())
        ? moment
        : localDateTime(at, timezone).slice(0, CLOCK_LENGTH)
    })
  const clean = {
    ...unit,
    ...(when === undefined ? {} : { when: shown(when) }),
  }
  if (facts === undefined) return clean
  const line = shown(facts)
  const longer = line.length - facts.length
  return {
    ...clean,
    facts: line,
    ...(text.startsWith(facts)
      ? { text: line + text.slice(facts.length), length: unit.length + longer }
      : {}),
  }
}

/** Whether a text holds what its rule shows of every passage in the Mac's prompt. */
const holdsPassages = (
  text: string,
  { unit, sources, level }: OpenedUnit
): boolean =>
  sources.every(
    ({ passages }) =>
      passages !== undefined &&
      passages.every((passage) =>
        text.includes(
          unit.place === undefined || !level.hide.includes("when")
            ? passage
            : withoutPlace(passage, unit.place)
        )
      )
  )

/** Every word that may be told of an item. An event's place goes with its time. */
const everyWord = (unit: AccessUnit, { hide }: AccessDecision): string =>
  unit.place === undefined || !hide.includes("when")
    ? unit.text
    : (wordsWithoutPlace(unit) ?? "")

/**
 * When and where an event is: all that is told of it below every word, since its notes go only to a
 * reader that gets those. Its place goes with its time, as in the calendar tools.
 */
const whenAndWhere = (
  { facts, place }: AccessUnit,
  { hide }: AccessDecision
): string =>
  hide.includes("when")
    ? ""
    : [
        facts ?? "",
        place === undefined || place === "" ? "" : `Place: ${place}`,
      ]
        .filter((line) => line !== "")
        .join("\n")

/** What of an item goes under its heads, before the room is shared. */
type Part = {
  one: OpenedUnit
  /** Without what another part of the item says is hidden. */
  who: string
  about: string | undefined
  /** All of its title fits. */
  titled: boolean
  hiding: Hiding
  under: { above: string; sent: string }
  body: { kind: "text" | "summary"; text: string } | undefined
  /** The line or summary that its rule shows was made. */
  ready: boolean
  /** How long the item is as the Mac has it, which its summary was made by. */
  length: number
}

/**
 * The items to send, best first, in at most `room` bytes. One with no room left, or whose summary
 * is not there, is left out. `summarize` gives the model's summary, or undefined when there is none.
 */
export async function makeItems(
  opened: readonly OpenedUnit[],
  room: number,
  terms: ReadonlySet<string>,
  words: SensitiveWords,
  timezone: string,
  summarize: (
    unit: AccessUnit,
    length: number,
    hide: AccessDecision["hide"]
  ) => Promise<string | undefined>
): Promise<MadeItem[]> {
  const parts: Part[] = []
  let left = room
  for (const found of opened.slice(0, MOST_ITEMS)) {
    await breathe()
    const { level } = found
    // Where its times are hidden, there is no clock to show them on.
    const unit = level.hide.includes("when")
      ? found.unit
      : onOwnersClock(found.unit, timezone)
    const one = { ...found, unit }
    const { who: whole = "" } = unit
    const by: Hiding = {
      ...words,
      hide: level.hide,
      names: [...unit.names, ...(whole === "" ? [] : [whole])],
    }
    const known = detailsOf(
      [
        { text: whole },
        { text: unit.about ?? "", under: whole },
        { text: unit.text, under: `${whole}\n${unit.about ?? ""}` },
      ],
      by
    )
    const hiding: Hiding = { ...by, known }
    await breathe()
    const { text: who } = shorten(whole, { characters: MAX_WHO }, hiding, {
      above: "",
      sent: "",
    })
    const over = { above: whole, sent: who }
    const title = titleOf(unit, level)
    const titleRoom = { characters: MAX_ABOUT }
    const headed =
      title === undefined ? undefined : shorten(title, titleRoom, hiding, over)
    let about = headed?.text
    const under = {
      above: `${whole}\n${title ?? ""}`,
      sent: `${who}\n${about ?? ""}`,
    }
    const titled = headed?.all !== false
    const heads = ITEM_BYTES + bytes(`${who}${about ?? ""}`)
    if (heads + LEAST_TEXT > left - parts.length * LEAST_TEXT) break
    const zone = seeZone(level.see)
    let body: Part["body"]
    let ready = true
    if (zone === "every") {
      const text = everyWord(unit, level)
      if (text !== "") body = { kind: "text", text }
    } else if (zone === "summary") {
      const length = summaryLength(summaryCap(level.see, found.unit.length))
      const summary =
        unit.area === "calendar"
          ? shorten(
              whenAndWhere(unit, level),
              { characters: length },
              hiding,
              under
            ).text
          : length === 0
            ? undefined
            : await summarize(found.unit, length, level.hide)
      if (summary === undefined) continue
      if (summary !== "") body = { kind: "summary", text: summary }
    } else if (zone === "about" && about === undefined) {
      const line = await summarize(found.unit, TOPIC_LINE, level.hide)
      ready = line !== undefined
      about =
        line === undefined
          ? undefined
          : shorten(line, titleRoom, hiding, over).text
    }
    left -= heads
    parts.push({
      one,
      who,
      about,
      titled,
      body,
      ready,
      hiding,
      under,
      length: found.unit.length,
    })
  }

  // The short ones first: what they do not need goes to the long ones.
  const texts = new Map<Part, ReturnType<typeof shorten>>()
  const byNeed = parts
    .flatMap((part) =>
      part.body === undefined ? [] : [{ part, body: part.body }]
    )
    .sort((a, b) => bytes(a.body.text) - bytes(b.body.text))
  for (const [index, { part, body }] of byNeed.entries()) {
    await breathe()
    const share = Math.floor(left / (byNeed.length - index))
    const made = shorten(
      body.text,
      {
        characters: body.kind === "text" ? MAX_TEXT : MAX_SUMMARY,
        bytes: share,
      },
      part.hiding,
      part.under,
      // Of a long text, the parts that hold a word of the question.
      body.kind === "text"
        ? (whole) => matchingPassages(whole, terms)
        : undefined
    )
    left -= bytes(made.text)
    texts.set(part, made)
  }

  return parts.map((part): MadeItem => {
    const { one, who, about, titled, body, ready, length } = part
    const { unit, sources, matches, sensitive, level } = one
    const { text, all } = texts.get(part) ?? { text: "", all: true }
    const every = body?.kind === "text"
    // Its whole title is for the gate's stand-ins, which a provider is given none of (ADR 0025).
    const facts = { ...factsOf(unit) }
    delete facts.titled
    return {
      sources: sources.length,
      whole:
        every &&
        all &&
        titled &&
        text.length === unit.length &&
        level.hide.length === 0 &&
        !text.includes(HIDDEN),
      complete:
        ready &&
        titled &&
        (every ? (all && !unit.cut) || holdsPassages(text, one) : all),
      item: {
        tag: sources[0].tag,
        area: unit.area,
        ...facts,
        matches,
        sensitive,
        names: [...unit.names],
        ...(unit.keptIn === undefined ? {} : { keptIn: [...unit.keptIn] }),
        ...(who === "" ? {} : { who }),
        ...(unit.when === undefined || !DATE.test(unit.when)
          ? {}
          : { when: unit.when }),
        ...(unit.place === undefined || unit.place === ""
          ? {}
          : { place: unit.place.slice(0, MOST_PLACE) }),
        ...(about === undefined || about === "" ? {} : { about }),
        ...(text === "" ? {} : every ? { text } : { summary: text }),
        length,
      },
    }
  })
}

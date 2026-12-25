import {
  accessRulesProblem,
  flaggedText,
  holdsPassword,
  seeZone,
  summaryCap,
  viewItem,
} from "@eido/schemas"
import type {
  AccessArea,
  AccessItemView,
  AccessSegment,
  AccessTryAnswer,
  AccessTryRequest,
} from "@eido/schemas"
import { queuedModelClient } from "../extraction/ingest"
import { parseAddress } from "../propose/draft-recipients"
import type { AccessModel } from "./model"
import { accessTo, topicsIn } from "./rules"
import type { SensitiveWords } from "./rules"
import { TOPIC_LINE, summarize, summaryLength, withoutHidden } from "./summary"
import { cutToWords, itemWithoutSecrets, withoutSecrets } from "./text"
import { SENSITIVE_TOPIC, isSensitive, judgeTopics, matchesOf } from "./topics"
import type { SenderReader } from "./senders"
import type { AccessUnit } from "./units"

// The owner's test bench (ADR 0023): what a party would get of a text under the rules being
// edited. It runs the same judging, summing up, deciding and hiding as a real item, and keeps
// nothing: no cache, no row, no log line.

export const ACCESS_TRY_PATH = "/access/try"

/** More pieces than this are not shown; the text itself is at most 8,000 characters. */
const MAX_SEGMENTS = 4_000

export class AccessTryInvalid extends Error {
  override readonly name = "AccessTryInvalid"
}

const ADDRESS = /[^\s<>()[\]"',;:]+@[^\s<>()[\]"',;:]+/gu
const PHONE = /\+?\d[\d\s().-]{6,20}\d/gu

/** The addresses written in the bench's "who" field, and for a text the phone numbers. */
const addressesIn = (who: string, area: "email" | "texts"): string[] => {
  const one = area === "email" ? parseAddress(who) : null
  if (one !== null) return [one]
  return [
    ...(who.match(ADDRESS) ?? []),
    ...(area === "texts" ? (who.replace(ADDRESS, " ").match(PHONE) ?? []) : []),
  ]
}

/**
 * Who the typed item is from, as a real one of its area would say it. Only a mail and a text name
 * anyone. An event with guests may be anyone's, and whoever sent a mail with two senders, or wrote
 * in a group chat, is nobody a rule could open it for.
 */
function factsIn(
  who: string,
  area: AccessArea,
  senders: Pick<SenderReader, "ofTyped">
): Pick<AccessUnit, "addresses" | "others" | "senderKinds"> {
  if (area !== "email" && area !== "texts")
    return {
      addresses: [],
      others: [],
      senderKinds: area === "calendar" && who !== "" ? undefined : [],
    }
  const named = addressesIn(who, area)
  const senderKinds = senders.ofTyped(area, named)
  return named.length === 1
    ? { addresses: named, others: [], senderKinds }
    : { addresses: [], others: named, senderKinds }
}

/** The areas whose tools name someone: who a mail or a text is from, or who a payment went to. */
const NAMES_WHO: readonly AccessArea[] = ["email", "texts", "money"]

export async function tryAccess(
  request: AccessTryRequest,
  model: AccessModel,
  words: SensitiveWords,
  senders: Pick<SenderReader, "ofTyped">,
  signal: AbortSignal
): Promise<AccessTryAnswer> {
  const problem = accessRulesProblem(request.rules)
  if (problem !== undefined) throw new AccessTryInvalid(problem)
  const { terms } = words
  const { area, party } = request
  const layers = [request.rules]
  const typedWho = request.who?.trim() ?? ""
  const who = NAMES_WHO.includes(area) ? typedWho : ""
  const typedAbout = request.about?.trim() ?? ""
  // The tools that list events and to-dos go by the owner's words, and ask no model. What was typed
  // without a title is one.
  const listed = area === "calendar" || area === "todos"
  const untitled = listed && typedAbout === ""
  const about = untitled ? request.text.trim() : typedAbout
  const text = untitled ? "" : request.text
  // The owner waits for this one, so it goes ahead of everything in the background.
  const client = queuedModelClient(model.queue, "foreground")
  const options = { contextTokens: model.contextTokens, signal }
  const topics = topicsIn(layers, area)
  // What the model reads never holds a password, here as for a real item.
  const safe = itemWithoutSecrets({ title: about, text })
  const item = {
    ...(who === "" ? {} : { who: withoutSecrets(who) }),
    ...(about === "" ? {} : { about: safe.title }),
    text: safe.text,
    material:
      area === "texts" ? "message" : area === "email" ? "mail" : "document",
  } as const
  const judged = await judgeTopics(
    client,
    item,
    listed ? topics : [SENSITIVE_TOPIC, ...topics],
    options
  )
  const { matches } = matchesOf(topics, judged)
  const sensitive = listed ? flaggedText(about, words) : isSensitive(judged)
  const { see, hide, act, readFrom, actFrom } = accessTo(
    layers,
    {
      area,
      id: "",
      ...factsIn(typedWho, area, senders),
      // A made-up sender is in no mail, so an example says which kind it stands for.
      ...(request.senderKinds === undefined
        ? {}
        : { senderKinds: request.senderKinds }),
    },
    matches,
    party
  )
  const withheld = sensitive && hide.includes("sensitive")
  const zone = seeZone(see)
  const readable = withoutHidden(item, { hide, terms })
  // An event's notes go nowhere but into an answer to a party that gets every word.
  const noNotes = area === "calendar" && zone !== "every"
  // Notes with one of the owner's words in them are held back whole by the to-do tool.
  const notesHeld =
    area === "todos" && hide.includes("sensitive") && flaggedText(text, words)
  const length = summaryLength(summaryCap(see, item.text.length))
  // As for a real item: a payment is one line written by code, and a text without a subject gets
  // a line that says what it is about.
  const summary =
    withheld || noNotes || notesHeld || zone !== "summary"
      ? undefined
      : area === "money"
        ? cutToWords(item.text, length)
        : await summarize(client, readable, length, options)
  const line =
    withheld || zone !== "about" || about !== ""
      ? undefined
      : await summarize(client, readable, TOPIC_LINE, options)
  const view = viewItem(
    {
      id: "try",
      ...(who === "" ? {} : { who }),
      ...(about === "" ? {} : { about }),
      ...(line === undefined ? {} : { about: line }),
      text,
      ...(summary === undefined ? {} : { summary }),
      sensitive,
    },
    { see, hide },
    terms
  )
  const shown: Partial<AccessItemView> = typeof view === "object" ? view : {}
  const held: AccessSegment[] = [{ hidden: "sensitive" }]
  const said = notesHeld && !withheld && zone === "every" ? held : shown.text
  return {
    matches,
    sensitive,
    password: holdsPassword([typedWho, typedAbout, request.text].join("\n")),
    see,
    hide: [...hide],
    act,
    readFrom,
    actFrom,
    gets:
      view === undefined
        ? "nothing"
        : view === "count"
          ? "count"
          : view.withheld === true
            ? "withheld"
            : "view",
    ...(shown.who === undefined
      ? {}
      : { who: shown.who.slice(0, MAX_SEGMENTS) }),
    ...(shown.about === undefined
      ? {}
      : { about: shown.about.slice(0, MAX_SEGMENTS) }),
    ...(said === undefined ? {} : { text: said.slice(0, MAX_SEGMENTS) }),
    summarized: shown.summarized === true,
  }
}

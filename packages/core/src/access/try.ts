import {
  accessRulesProblem,
  holdsPassword,
  seeZone,
  summaryCap,
  viewItem,
} from "@eido/schemas"
import type {
  AccessArea,
  AccessItemView,
  AccessTryAnswer,
  AccessTryRequest,
} from "@eido/schemas"
import { queuedModelClient } from "../extraction/ingest"
import type { AccessModel } from "./model"
import { accessTo, topicsIn } from "./rules"
import type { AccessRules } from "./rules"
import { TOPIC_LINE, summarize, summaryLength, withoutHidden } from "./summary"
import { cutToWords, withoutSecrets } from "./text"
import { SENSITIVE_TOPIC, judgeTopics, matchesOf } from "./topics"
import type { SenderReader } from "./senders"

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
const addressesIn = (who: string, area: AccessArea): string[] => [
  ...(who.match(ADDRESS) ?? []),
  ...(area === "texts" ? (who.replace(ADDRESS, " ").match(PHONE) ?? []) : []),
]

export async function tryAccess(
  request: AccessTryRequest,
  model: AccessModel,
  terms: AccessRules["terms"],
  senders: Pick<SenderReader, "ofTyped">,
  signal: AbortSignal
): Promise<AccessTryAnswer> {
  const problem = accessRulesProblem(request.rules)
  if (problem !== undefined) throw new AccessTryInvalid(problem)
  const { area, party, text } = request
  const layers = [request.rules]
  const who = request.who?.trim() ?? ""
  const about = request.about?.trim() ?? ""
  // The owner waits for this one, so it goes ahead of everything in the background.
  const client = queuedModelClient(model.queue, "foreground")
  const options = { contextTokens: model.contextTokens, signal }
  const topics = topicsIn(layers, area)
  // What the model reads never holds a password, here as for a real item.
  const item = {
    ...(who === "" ? {} : { who: withoutSecrets(who) }),
    ...(about === "" ? {} : { about: withoutSecrets(about) }),
    text: withoutSecrets(text),
    material:
      area === "texts" ? "message" : area === "email" ? "mail" : "document",
  } as const
  const { matches, sensitive } = matchesOf(
    topics,
    await judgeTopics(client, item, [SENSITIVE_TOPIC, ...topics], options)
  )
  const addresses = addressesIn(who, area)
  const { see, hide, act, readFrom, actFrom } = accessTo(
    layers,
    {
      area,
      id: "",
      addresses,
      // A made-up sender is in no mail, so an example says which kind it stands for.
      senderKinds: request.senderKinds ?? senders.ofTyped(area, addresses),
    },
    matches,
    party
  )
  const withheld = sensitive && hide.includes("sensitive")
  const zone = seeZone(see)
  const readable = withoutHidden(item, { hide, terms })
  const length = summaryLength(summaryCap(see, item.text.length))
  // As for a real item: a payment is one line written by code, and a text without a subject gets
  // a line that says what it is about.
  const summary =
    withheld || zone !== "summary"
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
  return {
    matches,
    sensitive,
    password: holdsPassword([who, about, text].join("\n")),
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
    ...(shown.text === undefined
      ? {}
      : { text: shown.text.slice(0, MAX_SEGMENTS) }),
    summarized: shown.summarized === true,
  }
}

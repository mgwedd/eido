import {
  ACCESS_HIDES,
  HIDDEN,
  askedFor,
  heldTo,
  isApart,
  maskedText,
  maskText,
  seeZone,
  summaryCap,
  validateGateAssistantAskAnswer,
  validateGateAssistantWorkFailure,
  widest,
} from "@eido/schemas"
import type {
  AccessHide,
  GateAssistantAskAnswer,
  GateAssistantMailScope,
} from "@eido/schemas"
import { containsAddress, normalizeText } from "../address"
import { isDeterministicSensitive, sensitiveWords } from "../sensitivity"
import type { SensitivityConfig } from "../sensitivity"
import { decideItem } from "../decisions/places"
import { choiceInForce } from "../messages/scope"
import {
  ArgumentError,
  isRecord,
  onlyKeys,
  optionalBoolean,
  optionalInteger,
  optionalText,
  requiredText,
} from "./args"
import type { Args } from "./args"
import { ownApart } from "./own"
import { peopleOn } from "./people"
import { factsOf, readings } from "./shown"
import type { AssistantContext, WithheldReason } from "./types"
import { WorkUnavailable } from "./work"

// ask_local (#1338): the remote assistant asks a question, core's Ask answers it on the local
// model over what is open to it, mail, texts, documents, calendar and to-dos alike, and only the
// answer text comes back through the work channel (work.ts). Core leaves out what the owner's
// access rules do not open to the party and says what it used; the gate decides each of those again
// (ADR 0023), hides in the answer what any of them hides, and withholds it when one is not open or
// the rules changed meanwhile. Neither side lets it draw on what the party wrote by stand-in
// (own.ts). Then the gate applies ADR 0012's checks for
// anything that leaves the Mac: a size limit, the owner's sensitivity rules, and a refusal of an
// answer that quotes addresses or mail headers (raw mail), read through the same folding as the
// shared address detector. Core withholds an answer that repeats its source material word for
// word. Every withheld answer, and a question eido found nothing for, reads the same to the remote
// client, so the outcome tells it nothing about what is on the Mac; the reason goes only to the
// local audit. The rate limit is the tool's `perHour`, applied in mcp.ts. Core fences the question
// as untrusted material in every prompt.
//
// `mail` narrows a question to some of the mails (#1460), for an overview of many of them. It is
// offered, and taken, only while the rules open email to a summary. The scope comes from the
// argument alone, core answers over it and nothing else, and every check above applies as it is.

export const QUESTION_MAX = 1000
const ABOUT_MAX = 200
const MOST_DAYS = 365
/** How much of an email the rules must open for the mail scope: a summary. */
const SUMMARY_FROM = 30
export const MAIL_SCOPE_SCHEMA = {
  type: "object",
  description:
    "Answer over these emails only, for example for an overview of many of them. Give at least one of the three.",
  properties: {
    about: {
      type: "string",
      minLength: 1,
      maxLength: ABOUT_MAX,
      description: "Words that each email holds, such as a subject or a name",
    },
    days: {
      type: "integer",
      minimum: 1,
      maximum: MOST_DAYS,
      default: 30,
      description:
        "How far back. It makes no difference where the owner hides dates from you",
    },
    owed: {
      type: "boolean",
      description: "Only emails someone still waits for the owner's reply to",
    },
  },
  minProperties: 1,
  additionalProperties: false,
}
/**
 * UTF-8 bytes of answer text the gate passes on. An answer to a question is a few sentences;
 * one longer than this is more likely copied material than an answer.
 */
export const ANSWER_MAX_BYTES = 4 * 1024
/** Questions per hour: each runs a local-model Ask and holds the model queue. */
export const ASK_LOCAL_PER_HOUR = 20
/** How long the gate waits for core's answer; under the relay's 60 s request timeout. */
export const ASK_TIMEOUT_MS = 50_000

const UNAVAILABLE = "eido cannot answer this right now"
/** The one text the remote client sees for every withheld answer and for no match. */
export const WITHHELD_MESSAGE =
  "eido has no answer it can send for that question"

const HEADER_NAMES =
  "from|to|cc|bcc|subject|date|reply-to|sender|message-id|in-reply-to|references|received|return-path|content-type|content-transfer-encoding|content-disposition|mime-version"
/**
 * A raw mail or MIME header line: after any whitespace, quote, list or table marker, a header name
 * (perhaps in bold) and a `:`, `=` or a spaced dash ("From - Avery"; "To-do" is not one).
 */
const MAIL_HEADER = new RegExp(
  String.raw`^[\p{White_Space}>*|#_-]*(?:${HEADER_NAMES})[*_]*\p{White_Space}*(?:[:=]|[-\u2013\u2014](?:\p{White_Space}|$))`,
  "imu"
)
/** Line breaks `^` does not see, read as newlines so a header after one is still at a line start. */
const OTHER_BREAKS = /[\v\f\u0085]/gu

export type AskLocalResult =
  | { outcome: "ok"; value: Record<string, unknown> }
  | { outcome: "failed"; message: string }
  | { outcome: "withheld"; reason: WithheldReason }

/** Why the gate withholds an answer, or null to pass it on. */
export function withholdReason(
  answer: string,
  sensitivity: SensitivityConfig
): WithheldReason | null {
  if (Buffer.byteLength(answer) > ANSWER_MAX_BYTES) return "too_long"
  if (containsAddress(answer)) return "address"
  const folded = normalizeText(answer).replace(OTHER_BREAKS, "\n")
  if (MAIL_HEADER.test(folded)) return "mail_header"
  if (
    [answer, folded].some((text) => isDeterministicSensitive(text, sensitivity))
  )
    return "sensitive"
  return null
}

/**
 * What the party wrote by stand-in, by the rules in force now, for core: no question may draw on it,
 * and a search finds it by what the party wrote alone.
 */
export const apartNow = (context: AssistantContext) =>
  ownApart(
    context,
    readings(context, "email").some(({ hide }) => hide.includes("people"))
  )

/** Tells whether the rules are still those that are in force now. */
export function rulesHeld({ access }: AssistantContext): () => boolean {
  const now = () => JSON.stringify(access().layers)
  const before = now()
  return () => now() === before
}

/**
 * What the owner hides in anything the answer drew on, and the shortest summary they allow of any
 * of it, or why it may not go. An answer that names no source cannot be checked, so it does not go
 * either.
 */
function sourcesProblem(
  context: AssistantContext,
  used: GateAssistantAskAnswer["used"]
): WithheldReason | { hide: AccessHide[]; cap: number | undefined } {
  const { party, access } = context
  if (used.length === 0) return "not_open"
  const hidden = new Set<AccessHide>()
  let cap: number | undefined
  const now = access().layers
  const apart = apartNow(context)
  for (const source of used) {
    const { area, id, partOf, keptIn, matches, sensitive } = source
    const own = decideItem(now, party, {
      area,
      id,
      ...(partOf === undefined ? {} : { partOf }),
      facts: factsOf(source),
      matches,
    })
    const level = heldTo(own, now, { area, party }, keptIn)
    const zone = seeZone(level.see)
    if (zone !== "summary" && zone !== "every") return "not_open"
    if (sensitive && level.hide.includes("sensitive")) return "sensitive"
    // Core leaves these out: any answer drawn from one can say who a stand-in is.
    if (isApart(apart, source)) return "not_open"
    for (const hide of level.hide) hidden.add(hide)
    if (zone === "summary") {
      const most = summaryCap(level.see, source.length ?? 0)
      cap = Math.min(cap ?? most, most)
    }
  }
  return {
    hide: ACCESS_HIDES.filter((hide) => hidden.has(hide)),
    cap,
  }
}

/**
 * The first characters of a text, whole words of them. Cut after what is hidden is out: what tells
 * that a number is a code may stand last.
 */
export function cutToWords(text: string, most: number | undefined): string {
  if (most === undefined || text.length <= most) return text
  const space = text.slice(0, most + 1).search(/\s\S*$/u)
  // Never inside a character that takes two.
  return space > 0
    ? text.slice(0, space).trimEnd()
    : text.slice(0, most).replace(/[\uD800-\uDBFF]$/u, "")
}

/** The mail scope of a call, each of its keys read and bounded; undefined without one. */
function mailScope(
  args: Args,
  { access, party }: AssistantContext
): GateAssistantMailScope | undefined {
  const value = args["mail"]
  // While it is not offered, it is an argument there is none of.
  if (
    value === undefined ||
    widest(access().layers, "email", party).see < SUMMARY_FROM
  ) {
    onlyKeys(args, ["question"])
    return undefined
  }
  onlyKeys(args, ["question", "mail"])
  if (!isRecord(value) || Object.keys(value).length === 0)
    throw new ArgumentError("mail must hold about, days or owed")
  onlyKeys(value, ["about", "days", "owed"])
  const about = optionalText(value, "about", {
    min: 1,
    max: ABOUT_MAX,
    pattern: /\S/,
    hint: "a few words",
  })
  const days = optionalInteger(value, "days", 1, MOST_DAYS)
  const owed = optionalBoolean(value, "owed")
  return {
    ...(about === undefined ? {} : { about }),
    ...(days === undefined ? {} : { days }),
    ...(owed === undefined ? {} : { owed }),
  }
}

export async function askLocal(
  args: Args,
  context: AssistantContext
): Promise<AskLocalResult> {
  const { party, work } = context
  const { sensitivity } = context.policy
  const mail = mailScope(args, context)
  const question = requiredText(args, "question", {
    min: 1,
    max: QUESTION_MAX,
    pattern: /\S/,
    hint: "a question",
  })
  const layers = [...context.access().layers]
  if (work === undefined || layers.length === 0)
    return { outcome: "failed", message: UNAVAILABLE }
  const apart = apartNow(context)
  const same = rulesHeld(context)
  const chosen = choiceInForce(context.db)
  let body: unknown
  try {
    body = await work.ask(
      {
        kind: "ask",
        question,
        party,
        layers,
        ...(apart === undefined ? {} : { apart }),
        ...(mail === undefined ? {} : { mail }),
      },
      { timeoutMs: ASK_TIMEOUT_MS }
    )
  } catch (error) {
    if (error instanceof WorkUnavailable)
      return { outcome: "failed", message: UNAVAILABLE }
    throw error
  }
  if (validateGateAssistantWorkFailure(body).ok)
    return { outcome: "failed", message: "eido could not answer that" }
  const parsed = validateGateAssistantAskAnswer(body)
  if (!parsed.ok)
    return {
      outcome: "failed",
      message: "eido answered in an unexpected shape",
    }
  const { status, used } = parsed.value
  if (status === "no_match") return { outcome: "withheld", reason: "no_match" }
  if (status === "refused") return { outcome: "withheld", reason: "declined" }
  if (status === "withheld") return { outcome: "withheld", reason: "verbatim" }
  // Core took out what these rules hide. Under any others a name could still be in the answer, and
  // nothing here could tell it from the same word in the question.
  if (!same()) return { outcome: "withheld", reason: "rules_changed" }
  // Read again: the owner may have closed something while core was answering.
  const closed =
    used.some(({ area }) => area === "texts") &&
    (chosen === undefined || choiceInForce(context.db) !== chosen)
  // A question over mails is answered from mails.
  const beyond = mail !== undefined && used.some(({ area }) => area !== "email")
  const sources = closed || beyond ? "not_open" : sourcesProblem(context, used)
  if (typeof sources === "string")
    return { outcome: "withheld", reason: sources }
  const { cap, hide } = sources
  const answer = cutToWords(
    maskedText(
      maskText(parsed.value.answer, {
        // Core has taken the people on each source out before the model read it. A name of theirs
        // that is here is a word from somewhere else, such as the question, and to hide it for them
        // would say that they are there. So this goes by what a name looks like and by nothing else.
        ...peopleOn(context, { hide }),
        hide,
        ...sensitiveWords(sensitivity),
        // "What is the wifi password?" over a bare word says that the word is one.
        under: askedFor(question),
      })
    ),
    cap
  )
  if (answer.replaceAll(HIDDEN, "").trim() === "")
    return { outcome: "withheld", reason: "sensitive" }
  const reason = withholdReason(answer, sensitivity)
  if (reason !== null) return { outcome: "withheld", reason }
  return { outcome: "ok", value: { status: "answered", answer } }
}

import {
  ACCESS_HIDES,
  askedFor,
  heldTo,
  maskedText,
  maskText,
  seeZone,
  summaryCap,
  validateGateAssistantAskAnswer,
  validateGateAssistantWorkFailure,
} from "@eido/schemas"
import type { AccessHide, GateAssistantAskAnswer } from "@eido/schemas"
import { containsAddress, normalizeText } from "../address"
import { isDeterministicSensitive, sensitiveWords } from "../sensitivity"
import type { SensitivityConfig } from "../sensitivity"
import { decideItem } from "../decisions/places"
import { choiceInForce } from "../messages/scope"
import { onlyKeys, requiredText } from "./args"
import type { Args } from "./args"
import { factsOf, HIDDEN } from "./shown"
import type { AssistantContext, WithheldReason } from "./types"
import { WorkUnavailable } from "./work"

// ask_local (#1338): the remote assistant asks a question, core's Ask answers it on the local
// model over what is open to it, mail, texts, documents, calendar and to-dos alike, and only the
// answer text comes back through the work channel (work.ts). Core leaves out what the owner's
// access rules do not open to the party and says what it used; the gate decides each of those again
// (ADR 0023), hides in the answer what any of them hides, and withholds it when one is not open. Then the gate applies ADR 0012's checks for
// anything that leaves the Mac: a size limit, the owner's sensitivity rules, and a refusal of an
// answer that quotes addresses or mail headers (raw mail), read through the same folding as the
// shared address detector. Core withholds an answer that repeats its source material word for
// word. Every withheld answer, and a question eido found nothing for, reads the same to the remote
// client, so the outcome tells it nothing about what is on the Mac; the reason goes only to the
// local audit. The rate limit is the tool's `perHour`, applied in mcp.ts. Core fences the question
// as untrusted material in every prompt.

export const QUESTION_MAX = 1000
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
 * What the owner hides in anything the answer drew on, and the shortest summary they allow of any
 * of it, or why it may not go. An answer that names no source cannot be checked, so it does not go
 * either.
 */
function sourcesProblem(
  { party, access }: AssistantContext,
  used: GateAssistantAskAnswer["used"]
):
  | WithheldReason
  | { hide: AccessHide[]; names: string[]; cap: number | undefined } {
  if (used.length === 0) return "not_open"
  const hidden = new Set<AccessHide>()
  let cap: number | undefined
  const now = access().layers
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
    for (const hide of level.hide) hidden.add(hide)
    if (zone === "summary") {
      const most = summaryCap(level.see, source.length ?? 0)
      cap = Math.min(cap ?? most, most)
    }
  }
  return {
    hide: ACCESS_HIDES.filter((hide) => hidden.has(hide)),
    names: [...new Set(used.flatMap((source) => source.names ?? []))],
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

export async function askLocal(
  args: Args,
  context: AssistantContext
): Promise<AskLocalResult> {
  const { party, work } = context
  const { sensitivity } = context.policy
  onlyKeys(args, ["question"])
  const question = requiredText(args, "question", {
    min: 1,
    max: QUESTION_MAX,
    pattern: /\S/,
    hint: "a question",
  })
  const layers = [...context.access().layers]
  if (work === undefined || layers.length === 0)
    return { outcome: "failed", message: UNAVAILABLE }
  const chosen = choiceInForce(context.db)
  let body: unknown
  try {
    body = await work.ask(
      { kind: "ask", question, party, layers },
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
  // Read again: the owner may have closed something while core was answering.
  const closed =
    used.some(({ area }) => area === "texts") &&
    (chosen === undefined || choiceInForce(context.db) !== chosen)
  const sources = closed ? "not_open" : sourcesProblem(context, used)
  if (typeof sources === "string")
    return { outcome: "withheld", reason: sources }
  const { cap, ...hidden } = sources
  const answer = cutToWords(
    maskedText(
      maskText(parsed.value.answer, {
        ...hidden,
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

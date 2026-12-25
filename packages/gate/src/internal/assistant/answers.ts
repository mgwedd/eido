import {
  askedFor,
  hideSecrets,
  validateGateAssistantAskAnswer,
  validateGateAssistantWorkFailure,
} from "@eido/schemas"
import type { MaskedItem } from "@eido/schemas"
import { PATTERN_KINDS } from "../inference/masking"
import { isDeterministicSensitive } from "../sensitivity"
import type { SensitivityConfig } from "../sensitivity"
import { onlyKeys, requiredText } from "./args"
import type { Args } from "./args"
import { cleanText, detailLeft, redactDetails, withoutLabels } from "./redact"
import { repeatsMaterial } from "./verbatim"
import { WorkUnavailable } from "./work"
import type { AssistantWork, WorkJob } from "./work"

// ask_local (#1338): the remote assistant asks a question, core's Ask answers it on the local
// model over the owner's mail, files and calendar, and only the answer text comes back through the
// work channel (work.ts). `releaseText` decides what a remote client sees of any text written from
// mail (#1460): a size limit, the owner's sensitivity rules, a refusal of mail headers and of text
// copied from the material, then hidden passwords (#1501) and redaction (redact.ts), and a second look at the result. The gate
// makes every one of these checks itself; core sends the material so that it can, and nothing core
// or the model says about the text counts. An answer flagged as sensitive says only that. Every
// other withheld answer, and a question eido found nothing for, reads the same to the remote
// client; the reason goes only to the local audit. The rate limit is the tool's `perHour`, applied
// in mcp.ts. Core fences the question as untrusted material in every prompt.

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
const WITHHELD_MESSAGE = "eido has no answer it can send for that question"
const SENSITIVE_MESSAGE = "withheld as sensitive"

/** Why an answer did not reach the remote client; written to the local audit only. */
export type WithheldReason =
  | "too_long"
  | "detail"
  | "mail_header"
  | "sensitive"
  | "verbatim"
  | "no_match"
  | "declined"

/** What the remote client sees of a withheld answer: whether it was flagged, and nothing else. */
export function withheldMessage(reason: WithheldReason): string {
  return reason === "sensitive" ? SENSITIVE_MESSAGE : WITHHELD_MESSAGE
}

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
export type AnswerResult =
  | { outcome: "ok"; value: Record<string, unknown> }
  | { outcome: "failed"; message: string }
  | { outcome: "withheld"; reason: WithheldReason }

/**
 * True when the owner's rules flag what the text is about: a term of theirs, or a pattern of their
 * own. The shipped patterns (mail address, phone, long number) name details, which are redacted.
 */
function flagged(text: string, sensitivity: SensitivityConfig): boolean {
  const topics: SensitivityConfig = {
    ...sensitivity,
    patterns: Object.fromEntries(
      Object.entries(sensitivity.patterns).filter(
        ([name]) => !Object.hasOwn(PATTERN_KINDS, name)
      )
    ),
  }
  const folded = cleanText(text)
  return [
    text,
    folded,
    folded.replace(/\s+/gu, " "),
    // Emphasis marks inside a word or between two.
    folded.replace(/[*_`~]+/gu, "").replace(/\s+/gu, " "),
  ].some((form) => isDeterministicSensitive(form, topics))
}

export type Released =
  { ok: true; text: string } | { ok: false; reason: WithheldReason }

/** What a text was written from. */
export type Origin = {
  /** The material, each part under its title; one object for every text of the same origin. */
  item: MaskedItem
  /** The title the text itself stands under. */
  under?: string
  /** For a name or a subject, which the owner lets through as written. */
  mayRepeat?: true
}

/**
 * What may leave of `text`, written on this Mac: the text with its passwords hidden and its details
 * as labels, or the reason all of it is held back.
 */
export function releaseText(
  text: string,
  { item, under = "", mayRepeat }: Origin,
  sensitivity: SensitivityConfig
): Released {
  const held = (reason: WithheldReason): Released => ({ ok: false, reason })
  const tooLong = (part: string) => Buffer.byteLength(part) > ANSWER_MAX_BYTES
  if (tooLong(text)) return held("too_long")
  const clean = cleanText(text)
  // Folding and labels can both make a text longer, and the result is what leaves.
  if (tooLong(clean)) return held("too_long")
  if (flagged(text, sensitivity)) return held("sensitive")
  if (mayRepeat !== true && MAIL_HEADER.test(clean)) return held("mail_header")
  // Read as given too: cleaning can join a password to the word before it.
  const shown = cleanText(hideSecrets(text, { under, item }))
  const redacted = redactDetails(
    hideSecrets(shown, { under, item }),
    sensitivity
  )
  if (mayRepeat !== true) {
    const parts = item.map((part) => cleanText(part.text))
    const source = parts.join("\n\n")
    // Again without the labels: one inside a copied run must not hide the run.
    if (
      parts.some((part) => part.trim() === "") ||
      repeatsMaterial(clean, source) ||
      repeatsMaterial(withoutLabels(redacted), source)
    )
      return held("verbatim")
  }
  if (tooLong(redacted)) return held("too_long")
  if (detailLeft(redacted, sensitivity)) return held("detail")
  return { ok: true, text: redacted }
}

/** Core's answer to a job, or the failure a tool reports instead of it. */
export async function askCore(
  work: AssistantWork | undefined,
  job: WorkJob,
  failed: string,
  timeoutMs?: number
): Promise<{ ok: true; body: unknown } | { ok: false; result: AnswerResult }> {
  const failure = (message: string) =>
    ({ ok: false, result: { outcome: "failed", message } }) as const
  if (work === undefined) return failure(UNAVAILABLE)
  let body: unknown
  try {
    body = await work.ask(job, timeoutMs === undefined ? {} : { timeoutMs })
  } catch (error) {
    if (error instanceof WorkUnavailable) return failure(UNAVAILABLE)
    throw error
  }
  if (validateGateAssistantWorkFailure(body).ok) return failure(failed)
  return { ok: true, body }
}

export const UNEXPECTED_SHAPE: AnswerResult = {
  outcome: "failed",
  message: "eido answered in an unexpected shape",
}

export async function askLocal(
  args: Args,
  work: AssistantWork | undefined,
  sensitivity: SensitivityConfig
): Promise<AnswerResult> {
  onlyKeys(args, ["question"])
  const question = requiredText(args, "question", {
    min: 1,
    max: QUESTION_MAX,
    pattern: /\S/,
    hint: "a question",
  })
  const reply = await askCore(
    work,
    { kind: "ask", question },
    "eido could not answer that",
    ASK_TIMEOUT_MS
  )
  if (!reply.ok) return reply.result
  const parsed = validateGateAssistantAskAnswer(reply.body)
  if (!parsed.ok) return UNEXPECTED_SHAPE
  const { status, answer, material } = parsed.value
  if (status === "no_match") return { outcome: "withheld", reason: "no_match" }
  if (status === "refused") return { outcome: "withheld", reason: "declined" }
  if (status === "withheld") return { outcome: "withheld", reason: "verbatim" }
  // Without the material the gate cannot check for copied text, so it takes no answer.
  if (material === undefined) return UNEXPECTED_SHAPE
  const released = releaseText(
    answer,
    { item: [{ text: material }], under: askedFor(question) },
    sensitivity
  )
  if (!released.ok) return { outcome: "withheld", reason: released.reason }
  return {
    outcome: "ok",
    value: { status: "answered", answer: released.text },
  }
}

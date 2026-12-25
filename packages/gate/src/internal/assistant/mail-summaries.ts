import {
  askedFor,
  validateGateAssistantAttention,
  validateGateAssistantMailSummary,
} from "@eido/schemas"
import type { SensitivityConfig } from "../sensitivity"
import {
  ASK_TIMEOUT_MS,
  askCore,
  releaseText,
  UNEXPECTED_SHAPE,
} from "./answers"
import type { AnswerResult } from "./answers"
import { ArgumentError, onlyKeys, optionalInteger, optionalText } from "./args"
import type { Args } from "./args"
import { cleanText } from "./redact"
import type { AssistantWork } from "./work"

// The two mail tools of the `mail_summaries` surface (#1460, ADR 0019 decision 10). Both return
// what the local model wrote about the owner's mail, never the mail: `summarize_mail` asks core for
// a new summary, `needs_attention` reads the summaries core already stored for owed replies. The
// arguments choose the mail; core turns them into the search in code, so nothing in a mail can
// widen it. Every text passes `releaseText`, and one that does not withholds the whole answer.

/** Summaries per hour: each holds the local model like a question does. */
export const SUMMARIZE_MAIL_PER_HOUR = 20
export const NEEDS_ATTENTION_PER_HOUR = 20
export const MAIL_FILTER_MAX = 200
export const ATTENTION_MAX_LIMIT = 10
const ATTENTION_DEFAULT_LIMIT = 5
/** UTF-8 bytes of the whole list; each text in it also has the limit of one answer. */
export const ATTENTION_MAX_BYTES = 8 * 1024
/** The words of a name or a subject, on one line; a stranger chose them. */
const PERSON_MAX = 100
const SUBJECT_MAX = 200

const FILTER_TEXT = {
  min: 1,
  max: MAIL_FILTER_MAX,
  pattern: /[\p{L}\p{N}]/u,
  hint: "words to look for",
}

function optionalDay(args: Args, key: string): string | undefined {
  const day = optionalText(args, key, {
    max: 10,
    pattern: /^\d{4}-\d{2}-\d{2}$/,
    hint: "a day as YYYY-MM-DD",
  })
  if (day === undefined) return undefined
  const time = Date.parse(`${day}T00:00:00.000Z`)
  // "2026-02-30" parses to another day, or to none.
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== day)
    throw new ArgumentError(`${key} must be a day as YYYY-MM-DD`)
  return day
}

export async function summarizeMail(
  args: Args,
  work: AssistantWork | undefined,
  sensitivity: SensitivityConfig
): Promise<AnswerResult> {
  onlyKeys(args, ["subject", "person", "from", "to"])
  const subject = optionalText(args, "subject", FILTER_TEXT)
  const person = optionalText(args, "person", FILTER_TEXT)
  const from = optionalDay(args, "from")
  const to = optionalDay(args, "to")
  const filter = {
    ...(subject === undefined ? {} : { subject }),
    ...(person === undefined ? {} : { person }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
  }
  if (Object.keys(filter).length === 0)
    throw new ArgumentError("one of subject, person, from or to is required")
  if (from !== undefined && to !== undefined && from > to)
    throw new ArgumentError("from must not be after to")
  const reply = await askCore(
    work,
    { kind: "mail_summary", ...filter },
    "eido could not summarize that mail",
    ASK_TIMEOUT_MS
  )
  if (!reply.ok) return reply.result
  const parsed = validateGateAssistantMailSummary(reply.body)
  if (!parsed.ok) return UNEXPECTED_SHAPE
  const { status, summary, read, found, material } = parsed.value
  if (status === "no_match") return { outcome: "withheld", reason: "no_match" }
  if (status === "withheld") return { outcome: "withheld", reason: "verbatim" }
  if (material === undefined) return UNEXPECTED_SHAPE
  const released = releaseText(
    summary,
    { item: [{ text: material }], under: askedFor(subject ?? "") },
    sensitivity
  )
  if (!released.ok) return { outcome: "withheld", reason: released.reason }
  return { outcome: "ok", value: { summary: released.text, read, found } }
}

/**
 * A name or a subject on one line, cut to its limit, here or in core. The end of a cut text goes
 * too: half a number is too short to be told from any other digits.
 */
function oneLine(text: string, max: number): string {
  const line = [...cleanText(text).replace(/\s+/gu, " ").trim()]
    .slice(0, max)
    .join("")
  return text.length < max ? line : line.replace(/[\s\d().+\p{Pd}]*\S*$/u, "")
}

export async function needsAttention(
  args: Args,
  work: AssistantWork | undefined,
  sensitivity: SensitivityConfig
): Promise<AnswerResult> {
  onlyKeys(args, ["limit"])
  const limit =
    optionalInteger(args, "limit", 1, ATTENTION_MAX_LIMIT) ??
    ATTENTION_DEFAULT_LIMIT
  const reply = await askCore(
    work,
    { kind: "needs_attention", limit },
    "eido could not read what needs attention"
  )
  if (!reply.ok) return reply.result
  const parsed = validateGateAssistantAttention(reply.body)
  if (!parsed.ok) return UNEXPECTED_SHAPE
  const threads: Record<string, unknown>[] = []
  for (const thread of parsed.value.threads.slice(0, limit)) {
    // The subject can say that a word of the mail is a password, and the other way round.
    const under = thread.subject ?? ""
    const item = [
      ...(under === "" ? [] : [{ text: under }]),
      { text: thread.material, under },
    ]
    // Checked as one text, so a run copied across two sentences is still one run.
    const written = [
      ...thread.summary,
      ...(thread.ask === null ? [] : [thread.ask]),
    ]
    const whole = releaseText(written.join("\n"), { item, under }, sensitivity)
    if (!whole.ok) return { outcome: "withheld", reason: whole.reason }
    const texts: string[] = []
    for (const text of written) {
      const released = releaseText(text, { item, under }, sensitivity)
      if (!released.ok) return { outcome: "withheld", reason: released.reason }
      texts.push(released.text)
    }
    const theirs: Record<string, string> = {}
    for (const [key, text, max] of [
      ["person", thread.person, PERSON_MAX],
      ["subject", thread.subject, SUBJECT_MAX],
    ] as const) {
      const line = text === null ? "" : oneLine(text, max)
      if (line === "") continue
      const released = releaseText(line, { item, mayRepeat: true }, sensitivity)
      if (!released.ok) return { outcome: "withheld", reason: released.reason }
      theirs[key] = released.text
    }
    threads.push({
      writtenByOthers: theirs,
      days: thread.days,
      summary: texts.slice(0, thread.summary.length),
      ask: texts[thread.summary.length] ?? null,
    })
  }
  const value = { owed: parsed.value.owed, threads }
  if (Buffer.byteLength(JSON.stringify(value)) > ATTENTION_MAX_BYTES)
    return { outcome: "withheld", reason: "too_long" }
  return { outcome: "ok", value }
}

import type { CoreApiReplyPreparation } from "@eido/schemas"
import { normalize, tokenize } from "../index/text"
import { normalizeMaterial } from "../inference/fence"
import { parseAddress } from "../propose/draft-recipients"
import { MAX_OPTIONS } from "./prompt"
import type { ReplyPrompt } from "./prompt"
import type { StyleSample } from "./style"
import type { ThreadMail } from "./thread"

// Holds the model's reply to the thread. Every refusal is a fixed code: it goes into the retry note
// and never carries the text it is about.

export type CheckedReply = Pick<
  CoreApiReplyPreparation,
  "summary" | "ask" | "deadline" | "options"
>

export type ReplyCheck =
  { ok: true; reply: CheckedReply } | { ok: false; failures: string[] }

const MAX_SENTENCES = 3
const MAX_SENTENCE = 500
const MAX_OUTCOME = 80
const MAX_BODY = 4000
const MAX_TEXT_BODY = 600
const MAX_GAP = 200
const MAX_GAPS = 20

const GAP = /\[\[([^[\]]+)\]\]/gu
const LINK = /\bhttps?:|\bwww\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S/iu
const ADDRESS = /[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+/gu
const CAPITALISED = /\p{Lu}[\p{L}\p{M}'’-]*/gu
const NUMBER = /\d+(?:[.,:/-]\d+)*/gu
/** Days the model may not make up. "May" and "march" are left out: they are ordinary words too. */
const DAY_WORDS = new Set(
  "monday tuesday wednesday thursday friday saturday sunday january february april june july august september october november december tomorrow tonight".split(
    " "
  )
)

const GREETING =
  /^(?:dear\b|(?:hi|hey|hello|good (?:morning|afternoon|evening))(?:[ \t]+[\p{L}'-]+){0,2}[ \t]*(?:[,!]|\n))/iu
const FORMAL_CLOSE =
  /\b(?:(?:kind|best|warm|kindest|warmest) (?:regards|wishes)|regards|sincerely|yours (?:truly|faithfully))\b[^\n]{0,20}(?:\n[^\n]{0,60}){0,2}$/iu
const CASUAL_CLOSE =
  /\n[ \t]*(?:best|cheers|thanks|thank you|many thanks)[ \t]*(?:,|[,.!]?[ \t]*\n)[^\n]{0,60}$/iu

/** What a sentence starts after: the start of a line, the end of a sentence, or a greeting. */
const OPENING =
  /(?:^|\n|[.!?…:;]|(?:^|\n)[ \t]*(?:dear|hi|hey|hello|good (?:morning|afternoon|evening))\b[^,\n]{0,60},)[^\p{L}\p{N}]*$/iu
/** A line that goes on in the next one, as mail with a fixed width has it. */
const WRAPPED = /([^\n]{50,}[^\n.!?…:;])\n(?=\S)/gu
/** Words of a greeting or a close, which people write with a capital anywhere. */
const COURTESY = new Set(
  "dear hey hello good morning afternoon evening best kind kindest warm warmest regards wishes sincerely yours truly faithfully cheers many thanks thank you".split(
    " "
  )
)
/** So many words in a row are no accident. */
const RUN = 5
const MIN_NAME = 3

/** Whether a text opens or closes the way a mail does. */
function readsLikeMail(body: string, ownerName: string): boolean {
  const lines = body.split("\n").map((line) => tokenize(line).join(" "))
  const name = tokenize(ownerName)
  const last = lines.length > 1 ? lines.at(-1) : undefined
  return (
    GREETING.test(body) ||
    FORMAL_CLOSE.test(body) ||
    CASUAL_CLOSE.test(body) ||
    (last !== undefined &&
      last !== "" &&
      (last === name.join(" ") || last === name[0]))
  )
}

/** Whether a text still holds a gap marker, whole or broken. */
export const hasGapMarker = (body: string): boolean =>
  body.includes("[[") || body.includes("]]")

const gapsOf = (body: string): string[] =>
  [...body.matchAll(GAP)].map((match) => (match[1] ?? "").trim())

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const clean = (value: unknown): string | undefined =>
  typeof value === "string" ? normalizeMaterial(value).trim() : undefined

const squeeze = (value: string): string =>
  normalize(value).replace(/\s+/gu, " ").trim()

/** The digits of a number, so that 1,250.00 and 1250 are the same. */
const digitsOf = (value: string): string =>
  value.replace(/[.,]0{1,2}$/u, "").replace(/\D/gu, "")

const numbersIn = (value: string): string[] =>
  [...value.matchAll(NUMBER)].map((match) => match[0])

/** Whether every number and day in `body` is in `shown`, comparing numbers by their digits. */
function factsAreShown(body: string, shown: string): boolean {
  const numbers = new Set(
    numbersIn(shown).flatMap((number) => [
      digitsOf(number),
      ...number.split(/\D/u),
    ])
  )
  const words = new Set(tokenize(shown))
  return (
    numbersIn(body).every((number) => numbers.has(digitsOf(number))) &&
    tokenize(body).every((word) => !DAY_WORDS.has(word) || words.has(word))
  )
}

/** Every run of `RUN` words in a text, without its case and punctuation. */
const runsOf = (value: string): Set<string> => {
  const words = tokenize(value)
  return new Set(
    words
      .slice(0, Math.max(0, words.length - RUN + 1))
      .map((_, at) => words.slice(at, at + RUN).join(" "))
  )
}

/** The words of a text that have a capital, and whether each opens a sentence. */
function capitalised(value: string): { word: string; opens: boolean }[] {
  const lines = value.replace(WRAPPED, "$1 ")
  return [...lines.matchAll(CAPITALISED)].flatMap((match) => {
    const opens = OPENING.test(lines.slice(0, match.index))
    return tokenize(match[0]).map((word) => ({ word, opens }))
  })
}

/** What a body took from the owner's mail to someone else and is in nothing it may draw on. */
function takenFrom(
  examples: readonly StyleSample[],
  allowed: string
): (body: string) => string[] {
  const samples = examples.map((example) => ({
    ...example,
    text: normalizeMaterial(example.text),
  }))
  const foreign = samples.filter((sample) => sample.foreign)
  const allowedRuns = runsOf(allowed)
  const runs = samples.map(({ text }) => runsOf(text))
  // A run that two examples share is how the owner writes, not what one of the mails says.
  const isOwn = (run: string): boolean =>
    allowedRuns.has(run) || runs.filter((one) => one.has(run)).length > 1
  const foreignRuns = new Set(
    foreign.flatMap(({ text }) => [...runsOf(text)]).filter((r) => !isOwn(r))
  )
  const allowedWords = new Set(tokenize(allowed))
  const words = foreign
    .flatMap(({ text }) => capitalised(text))
    .filter(({ word }) => word.length >= MIN_NAME && !COURTESY.has(word))
  const names = new Set([
    ...foreign.flatMap((sample) => sample.names),
    ...words.filter(({ opens }) => !opens).map(({ word }) => word),
  ])
  const openers = new Set(words.map(({ word }) => word))
  return (body) => [
    ...([...runsOf(body)].some((run) => foreignRuns.has(run))
      ? ["sentence_from_an_example"]
      : []),
    // Only with a capital: a name such as "Will" is an ordinary word too.
    ...(capitalised(body).some(
      ({ word, opens }) =>
        !allowedWords.has(word) &&
        (names.has(word) || (!opens && openers.has(word)))
    )
      ? ["name_from_an_example"]
      : []),
  ]
}

export function checkReply(
  text: string,
  prompt: Pick<ReplyPrompt, "refs" | "shown"> &
    Partial<Pick<ReplyPrompt, "examples">>,
  /** The people of the thread: a body may name no other address. */
  mails: readonly Pick<ThreadMail, "from" | "to">[],
  ownerName: string,
  form: "mail" | "text" = "mail"
): ReplyCheck {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, failures: ["not_json"] }
  }
  if (
    !isRecord(parsed) ||
    !Array.isArray(parsed["summary"]) ||
    !Array.isArray(parsed["options"])
  )
    return { ok: false, failures: ["wrong_shape"] }

  const failures = new Set<string>()
  const summary = (parsed["summary"] as unknown[]).map(clean)
  const sentences = summary.filter(
    (sentence): sentence is string => sentence !== undefined && sentence !== ""
  )
  if (
    sentences.length !== summary.length ||
    sentences.length < 1 ||
    sentences.length > MAX_SENTENCES
  )
    failures.add("summary_not_one_to_three_sentences")
  if (sentences.some((sentence) => sentence.length > MAX_SENTENCE))
    failures.add("text_too_long")

  const cited = (
    value: unknown
  ): { text: string; mail: { sha256: string; body: string } } | null => {
    if (value === null || value === undefined) return null
    const words = isRecord(value) ? clean(value["text"]) : undefined
    const cite = isRecord(value) ? value["cite"] : undefined
    if (words === undefined || typeof cite !== "string") {
      failures.add("wrong_shape")
      return null
    }
    const mail = prompt.refs.get(cite)
    if (mail === undefined) {
      failures.add("citation_outside_the_thread")
      return null
    }
    if (words.length > MAX_SENTENCE) failures.add("text_too_long")
    return words === "" ? null : { text: words, mail }
  }
  const ask = cited(parsed["ask"])
  const deadline = cited(parsed["deadline"])

  const people = new Set(
    mails.flatMap((mail) =>
      [mail.from, ...mail.to].flatMap((person) => parseAddress(person) ?? [])
    )
  )
  const allowed = `${prompt.shown}\n${ownerName}`
  const taken = takenFrom(prompt.examples ?? [], allowed)
  const options = (parsed["options"] as unknown[]).map((option) => ({
    outcome: (isRecord(option) ? clean(option["outcome"]) : undefined) ?? "",
    body: (isRecord(option) ? clean(option["body"]) : undefined) ?? "",
  }))
  if (options.length < 1 || options.length > MAX_OPTIONS)
    failures.add("not_one_to_three_options")
  const outcomes = new Set<string>()
  const bodies = new Set<string>()
  for (const { outcome, body } of options) {
    if (outcome === "") failures.add("empty_outcome")
    if (body === "") failures.add("empty_body")
    if (
      outcome.length > MAX_OUTCOME ||
      body.length > (form === "text" ? MAX_TEXT_BODY : MAX_BODY)
    )
      failures.add("text_too_long")
    if (form === "text" && readsLikeMail(body, ownerName))
      failures.add("greeting_or_sign_off_in_a_text")
    outcomes.add(tokenize(outcome).join(" "))
    bodies.add(squeeze(body))
    const gaps = gapsOf(body)
    const written = body.replace(GAP, " ")
    if (
      hasGapMarker(written) ||
      gaps.length > MAX_GAPS ||
      gaps.some((gap) => gap === "" || gap.length > MAX_GAP)
    )
      failures.add("broken_gap_marker")
    if (LINK.test(written)) failures.add("link_in_body")
    if (
      [...written.matchAll(ADDRESS)].some(
        ([address]) => !people.has(address.toLowerCase().replace(/\.+$/u, ""))
      )
    )
      failures.add("address_outside_the_thread")
    if (!factsAreShown(written, allowed))
      failures.add("number_or_day_not_in_the_material")
    // The gaps too: the owner may send what they say as it is.
    for (const failure of taken(body)) failures.add(failure)
  }
  if (outcomes.size < options.length) failures.add("duplicate_outcomes")
  if (bodies.size < options.length) failures.add("duplicate_bodies")

  if (failures.size > 0) return { ok: false, failures: [...failures] }
  // A deadline is shown as the mail's own words. One that is not in the mail is dropped.
  const stated =
    deadline !== null &&
    squeeze(normalizeMaterial(deadline.mail.body)).includes(
      squeeze(deadline.text)
    )
  return {
    ok: true,
    reply: {
      summary: sentences,
      ask:
        ask === null ? null : { text: ask.text, documentId: ask.mail.sha256 },
      deadline:
        deadline === null || !stated
          ? null
          : { text: deadline.text, documentId: deadline.mail.sha256 },
      options: options.map((option) => ({
        ...option,
        gaps: gapsOf(option.body),
      })),
    },
  }
}

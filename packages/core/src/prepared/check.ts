import type { CoreApiReplyPreparation } from "@eido/schemas"
import { normalize, tokenize } from "../index/text"
import { holdsOneTimeCode } from "../connectors/messages/one-time-code"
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
  "topic" | "summary" | "ask" | "deadline" | "options"
>

export type ReplyCheck =
  { ok: true; reply: CheckedReply } | { ok: false; failures: string[] }

const MAX_SENTENCES = 3
const MAX_TOPIC_WORDS = 4
const MAX_TOPIC = 60
const MAX_SENTENCE = 500
const MAX_OUTCOME = 80
const MAX_BODY = 4000
const MAX_TEXT_BODY = 600
const MAX_GAP = 200
const MAX_GAPS = 20

const GAP = /\[\[([^[\]]+)\]\]/gu
const LINK = /\bhttps?:|\bwww\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S/iu
/**
 * What an app could turn into a link in a text or in the lines about one: a host name with no path
 * ("example.com"), or a scheme and what follows it. The host of a mail address is left to the check
 * on addresses. "e.g.", "a.m." and "3.5" are no hosts. A missing space ("Hi.Thanks") and a file name
 * read like one and are refused too: without a list of every top level domain nothing tells them
 * apart, and it costs one more try.
 */
const HOST =
  /(?<!@[\p{L}\p{N}.-]*)[\p{L}\p{N}-]+\.(?:\p{L}{2,}|xn--[a-z0-9-]+)(?![\p{L}\p{N}]|[\p{L}\p{N}._%+-]*@[\p{L}\p{N}-]+\.)|\b[a-z][a-z0-9+.-]*:(?=[\p{L}\p{N}/+])/iu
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
/**
 * Words that greetings, thanks and closes are made of. A run of nothing else tells no news: "let me
 * know if you have any questions" says nothing about whoever it was written to.
 */
const PLEASANTRIES = new Set([
  ...COURTESY,
  ...`a all and any are back day do doing email finds for forward from getting great have hearing hope
  i if is know let look looking lovely mail me message much nice note please questions reply so soon
  that the this to week weekend well with work works`.split(/\s+/u),
])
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

const holdsLink = (text: string): boolean => LINK.test(text) || HOST.test(text)

const gapsOf = (body: string): string[] =>
  [...body.matchAll(GAP)].map((match) => (match[1] ?? "").trim())

export function isRecord(value: unknown): value is Record<string, unknown> {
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

/** Whether every number in `body` is in `shown`, compared by its digits. */
function numbersAreShown(body: string, shown: string): boolean {
  const numbers = new Set(
    numbersIn(shown).flatMap((number) => [
      digitsOf(number),
      ...number.split(/\D/u),
    ])
  )
  return numbersIn(body).every((number) => numbers.has(digitsOf(number)))
}

/** Whether every number and day in `body` is in `shown`. */
function factsAreShown(body: string, shown: string): boolean {
  const words = new Set(tokenize(shown))
  return (
    numbersAreShown(body, shown) &&
    tokenize(body).every((word) => !DAY_WORDS.has(word) || words.has(word))
  )
}

/** Letters and digits mixed in one word, long enough to be a code or a reference. */
const isCode = (word: string): boolean =>
  word.length >= 5 && /\p{L}/u.test(word) && /\d\D*\d/u.test(word)

/**
 * What is wrong with the lines that say what a conversation is about, or what it asks: they hold no
 * link and no one-time code, and an address, a number or a code only when the conversation has it.
 */
function lineFailures(
  lines: readonly string[],
  shown: string,
  where: "summary" | "ask"
): string[] {
  const text = lines.join("\n")
  const words = new Set(tokenize(shown))
  const known = shown.toLowerCase()
  return [
    ...(holdsLink(text) ? [`link_in_${where}`] : []),
    ...([...text.matchAll(ADDRESS)].every(([address]) =>
      known.includes(address.toLowerCase().replace(/\.+$/u, ""))
    )
      ? []
      : ["address_not_in_the_material"]),
    ...(numbersAreShown(text, shown) &&
    tokenize(text).every((word) => !isCode(word) || words.has(word))
      ? []
      : ["number_not_in_the_material"]),
    ...(holdsOneTimeCode(text) ? [`code_in_${where}`] : []),
  ]
}

/** The topic and the sentences on a conversation, with what is wrong with them. */
export function checkedLines(
  parsed: Record<string, unknown>,
  shown: string,
  maxSentences: number
): { topic: string; summary: string[]; failures: string[] } {
  const topic = clean(parsed["topic"]) ?? ""
  const words = tokenize(topic).length
  const { sentences, failures } = checkedSentences(
    parsed["summary"],
    maxSentences
  )
  return {
    topic,
    summary: sentences,
    failures: [
      ...failures,
      ...(words < 1 || words > MAX_TOPIC_WORDS || topic.length > MAX_TOPIC
        ? ["topic_not_two_to_four_words"]
        : []),
      ...lineFailures([topic, ...sentences], shown, "summary"),
    ],
  }
}

function checkedSentences(
  value: unknown,
  max: number
): { sentences: string[]; failures: string[] } {
  const given: unknown[] = Array.isArray(value) ? value : []
  const sentences = given
    .map(clean)
    .filter(
      (sentence): sentence is string =>
        sentence !== undefined && sentence !== ""
    )
  return {
    sentences,
    failures: [
      ...(sentences.length === given.length &&
      sentences.length >= 1 &&
      sentences.length <= max
        ? []
        : [
            max === MAX_SENTENCES
              ? "summary_not_one_to_three_sentences"
              : "summary_not_one_or_two_sentences",
          ]),
      ...(sentences.some((sentence) => sentence.length > MAX_SENTENCE)
        ? ["text_too_long"]
        : []),
    ],
  }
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
  shown: string,
  ownerName: string
): (body: string) => string[] {
  const allowed = `${shown}\n${ownerName}`
  const samples = examples.map((example) => ({
    ...example,
    text: normalizeMaterial(example.text),
  }))
  const foreign = samples.filter((sample) => sample.foreign)
  // What the person has read already: the material, and the owner's own mail to them. That two mails
  // to others say the same excuses nothing, since news is told to more than one friend.
  const told = new Set([
    ...runsOf(allowed),
    ...samples
      .filter((sample) => !sample.foreign)
      .flatMap(({ text }) => [...runsOf(text)]),
  ])
  const plain = new Set([...PLEASANTRIES, ...tokenize(ownerName)])
  const isOwn = (run: string): boolean =>
    told.has(run) || run.split(" ").every((word) => plain.has(word))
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
  const allowed = `${prompt.shown}\n${ownerName}`
  // A mail has its subject; only a text conversation is given a topic.
  const lines =
    form === "text" ? checkedLines(parsed, allowed, MAX_SENTENCES) : undefined
  const { sentences, failures: wrong } =
    lines === undefined
      ? checkedSentences(parsed["summary"], MAX_SENTENCES)
      : { sentences: lines.summary, failures: lines.failures }
  for (const failure of wrong) failures.add(failure)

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
  if (form === "text" && ask !== null)
    for (const failure of lineFailures([ask.text], allowed, "ask"))
      failures.add(failure)
  const deadline = cited(parsed["deadline"])

  const people = new Set(
    mails.flatMap((mail) =>
      [mail.from, ...mail.to].flatMap((person) => parseAddress(person) ?? [])
    )
  )
  const taken = takenFrom(prompt.examples ?? [], prompt.shown, ownerName)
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
    if (form === "text" ? holdsLink(`${outcome}\n${body}`) : LINK.test(written))
      failures.add("link_in_body")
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
      ...(lines === undefined ? {} : { topic: lines.topic }),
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

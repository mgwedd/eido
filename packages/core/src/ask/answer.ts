import { ACCESS_PARTIES } from "@eido/schemas"
import type { AskReader } from "@eido/schemas"
import type {
  AskResult,
  OnlyFailure,
  OutsideAnswer,
  OutsideTurn,
} from "./types"

// Pure post-processing of the model's answer. Every number and every citation the response
// reports is decided here, by code.

const NUMBER = new Intl.NumberFormat("en-US")

/** A count with thousands separators: 1284 -> "1,284". */
export const formatCount = (n: number): string => NUMBER.format(n)

/**
 * `read 6 of 1,284 matching messages in full`, and `and passages of 2` when the model read only
 * ranked passages of some.
 */
export function coverageLabel(
  readInFull: number,
  matched: number,
  readPartially = 0
): string {
  const full = `read ${formatCount(readInFull)} of ${formatCount(matched)} matching messages in full`
  return readPartially === 0
    ? full
    : `${full} and passages of ${formatCount(readPartially)}`
}

const partyName = (party: string): string =>
  ACCESS_PARTIES.find(({ id }) => id === party)?.name ?? party

const ONLY_FAILURES: Readonly<Record<OnlyFailure, string>> = {
  not_asked: ", and it could not be asked.",
  not_all: ", and not all of what was found could be got ready for it.",
  no_answer: ". It was asked and did not answer.",
  key_refused: ", and it refused your key.",
  no_use: ". It was asked and gave no usable answer.",
}

/** Why a question has no answer when only one reader may give it and it gave none. */
export const onlyReason = (party: string, why: OnlyFailure): string =>
  `Your rules let only ${partyName(party)} answer this${ONLY_FAILURES[why]}`

/** Who read how many items, for the result. */
export const readerOf = ({
  party,
  model,
  tags,
}: {
  party: string
  model?: string | undefined
  tags: readonly string[]
}): AskReader => ({
  party,
  ...(model === undefined ? {} : { model }),
  items: tags.length,
})

/** The result, with every reader that was sent items for it and did not write it. */
export function withAlsoAsked(
  result: AskResult,
  turn: Pick<OutsideTurn, "sent"> | undefined
): AskResult {
  const others = (turn?.sent ?? []).filter(
    ({ party }) => party !== result.readBy?.party
  )
  return others.length === 0 ? result : { ...result, alsoAsked: others }
}

/** The answer for a plan with no matches, written by code. */
export function noMatchAnswer(
  terms: string[],
  searched: number,
  scope: "index" | "collection" = "index"
): string {
  if (scope === "collection") {
    if (searched === 0)
      return "This collection has no indexed documents, so there is nothing to search."
    const quoted = terms.map((t) => `"${t}"`).join(", ")
    const documents = searched === 1 ? "document" : "documents"
    return `No match found for ${quoted} in this collection's ${formatCount(searched)} ${documents}.`
  }
  if (searched === 0)
    return "Nothing is indexed yet, so there is nothing to search."
  const quoted = terms.map((t) => `"${t}"`).join(", ")
  return `No match found for ${quoted} in ${formatCount(searched)} indexed messages.`
}

/**
 * What replaces an answer that claims something never happened. The index only shows what was
 * found, so the strongest honest wording is that the messages read did not contain it.
 */
export function absenceReplacement(
  readInFull: number,
  readPartially = 0
): string {
  const full = `No match found in the ${formatCount(readInFull)} messages read in full`
  return readPartially === 0
    ? `${full}.`
    : `${full} or the passages read from ${formatCount(readPartially)} more.`
}

export interface Facts {
  matches: number
  read: number
  searched: number
}

/** Replace `{matches}`, `{read}` and `{searched}` with the code-computed counts. */
export function substitutePlaceholders(text: string, facts: Facts): string {
  return text.replace(/\{(matches|read|searched)\}/g, (_, name: string) =>
    formatCount(
      name === "matches"
        ? facts.matches
        : name === "read"
          ? facts.read
          : facts.searched
    )
  )
}

export interface CheckedTags {
  text: string
  /** Real tags, in order of first appearance, without brackets. */
  cited: string[]
  /** Invented tags, in order of first appearance, without brackets. */
  dropped: string[]
}

/**
 * Keep the `[M<n>]` tags that name a pack member and remove the rest, together with the space
 * before them, so "done [M9]." reads "done.".
 */
export function checkTags(
  text: string,
  packTags: ReadonlySet<string>
): CheckedTags {
  const cited: string[] = []
  const dropped: string[] = []
  const kept = text.replace(/ ?\[M(\d+)\]/g, (match: string, n: string) => {
    const tag = `M${n}`
    if (packTags.has(tag)) {
      if (!cited.includes(tag)) cited.push(tag)
      return match
    }
    if (!dropped.includes(tag)) dropped.push(tag)
    return ""
  })
  return { text: kept.trim(), cited, dropped }
}

// "no match found" is allowed; these claim that something did not exist or happen.
const ABSENCE = [
  /\bnever\s+(happened|occurred|took\s+place|existed|exist|happen|occur)\b/i,
  /\b(did|does|do|has|have|had)\s*(n['’]t|\s+not)\s+(ever\s+)?(happen|happened|occur|occurred|exist|existed|take\s+place|taken\s+place)\b/i,
  /\b(has|have|had)\s+never\s+(been|happened|occurred|existed|taken\s+place)\b/i,
  /\bno\s+such\b/i,
  /\bnothing\s+(like\s+that\s+)?(ever\s+)?(happened|occurred)\b/i,
]

/** True when the text says that the messages do not hold the answer. */
export function saysNoMatch(text: string): boolean {
  return /\bno\s+match(?:es)?\s+(?:was\s+|were\s+)?found\b/i.test(text)
}

/** True when the text claims that something never happened, rather than that nothing matched. */
export function claimsAbsence(text: string): boolean {
  return ABSENCE.some((re) => re.test(text))
}

/** Whether an answer names one of the items its writer was given. */
const cites = (text: string, tags: readonly string[]): boolean =>
  checkTags(text, new Set(tags)).cited.length > 0

/** Whether an answer says something, and says where from. */
export const saysWhere = (text: string, tags: readonly string[]): boolean =>
  !saysNoMatch(text) && !claimsAbsence(text) && cites(text, tags)

export const isGoodAnswer = ({ text, tags }: OutsideAnswer): boolean =>
  saysWhere(text, tags)

/** Whether an answer can stand when nobody else may give one: "no match found" is one too. */
export const isUsableAnswer = ({ text, tags }: OutsideAnswer): boolean =>
  saysNoMatch(text) || cites(text, tags)

// Owner data a reply could state: mail, calendar, files, to-dos and what they hold.
const DATA_NOUN =
  "(?:e-?mails?|mails?|messages?|texts?|threads?|replies|attachments?|meetings?|events?|appointments?|files?|documents?|docs?|to-?dos?|tasks?|reminders?|invoices?|bills?)"
const COUNT =
  "(?:\\d[\\d,]*|no|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|a\\s+few|several|many|dozens\\s+of|hundreds\\s+of)"
const STATE =
  "(?:(?:new|unread|unanswered|upcoming|overdue|pending|open|recent)\\s+)*"
const OWNER_STORE =
  "(?:inbox|mailbox|mail|e-?mails?|calendar|schedule|files?|documents?|to-?dos?|to-?do\\s+list|reminders?|tasks?)"

// A chat reply reads nothing of the owner's data, so each of these is invented.
const OWNER_DATA = [
  // "3 unread emails", "two meetings", "no new messages"
  new RegExp(`\\b${COUNT}\\s+${STATE}${DATA_NOUN}\\b`, "i"),
  // "you have 3", "you've got a new email", "you received two"
  new RegExp(
    `\\byou(?:['’]ve|\\s+have|\\s+had|\\s+got|\\s+received|\\s+sent|\\s+missed)\\s+(?:got\\s+)?(?:${COUNT}\\b|an?\\s+${STATE}${DATA_NOUN}\\b)`,
    "i"
  ),
  // "your inbox is empty", "your calendar shows", "your files contain"
  new RegExp(
    `\\byour\\s+${OWNER_STORE}\\s+(?:is|are|was|were|has|have|had|shows?|showed|contains?|includes?|lists?|looks?)\\b`,
    "i"
  ),
  // "your next meeting", "your last email from"
  new RegExp(
    `\\byour\\s+(?:next|last|latest|most\\s+recent|upcoming|earliest|first|newest|oldest)\\s+(?:\\w+\\s+)?${DATA_NOUN}\\b`,
    "i"
  ),
  // A count placeholder belongs to a search answer, whose counts code computes.
  /\{(?:matches|read|searched)\}/,
]

/**
 * True when the text states something about the owner's mail, calendar, files or to-dos: a count
 * ("you have 3 unread emails"), a "you N" figure, or what a store holds ("your inbox is empty",
 * "your next meeting"). A reply that read none of that data cannot know it. Saying what Eido can
 * do ("I can search and read your mail") is not a claim.
 */
export function claimsOwnerData(text: string): boolean {
  return OWNER_DATA.some((re) => re.test(text))
}

// A chat reply saves and deletes no memory: only code does, and it says so itself.
const ADVERBS =
  "(?:\\s+(?:now|just|already|also|always|then|definitely|certainly|gladly|successfully|gone\\s+ahead\\s+and|(?:be|make)\\s+sure\\s+(?:to|I)))*\\s+"
const WILL = `\\b(?:I(?:['’]ll|\\s+will|\\s+shall|(?:['’]m|\\s+am)\\s+going\\s+to)|let\\s+me)${ADVERBS}`
const HAVE = `\\bI(?:['’]ve|\\s+have|['’]m|\\s+am)?${ADVERBS}`
/** How a reply starts before it says what it did: "Got it, noted." */
const OPENS =
  "^(?:(?:ok(?:ay)?|got\\s+it|sure(?:\\s+thing)?|great|perfect|thanks|thank\\s+you|all?\\s*right|understood|done|will\\s+do|of\\s+course|absolutely|certainly|yes|nice|good|and|consider\\s+(?:it|that|this)|duly|all)\\b[\\s,.:;!—–-]*)*"
const IT = "(?:that|this|it|them|these|those|everything|your)"
const MEMORY =
  "(?:(?:my|your|the|that|this|those|these|all|both|an?|new|one|two|three|\\d+)\\s+){1,3}(?:\\w+\\s+)?(?:memor(?:y|ies)|notes?|preferences?|profile|info(?:rmation)?|records?)"
/** "that.", "that preference", "you like tea" and "it from my memory", but not "that Oslo is a city". */
const WHAT = `(?:(?:\\s+${IT}(?:\\s+\\w+)?)?(?=\\s*(?:[.,;:!—–-]|$)|\\s+(?:that\\s+)?you(?!\\s+(?:a|some|the|time)\\b)|\\s+(?:down|for|as|now|too)\\b)|(?:\\s+\\w+){0,6}?\\s+${MEMORY}\\b)`

/** "I'll save that" and "Saved." `done` holds the other forms: "saving" and "saved". */
const claimOf = (does: string, done: string): RegExp =>
  new RegExp(
    `(?:${WILL}(?:${does})|(?:${HAVE}|${OPENS})(?:${done}))${WHAT}`,
    "i"
  )

/** "Got it, noted." and "That is saved now.", which nearly any answer can say of something else. */
const doneOf = (done: string): RegExp[] => [
  new RegExp(
    `^(?:[^.!?,;:]{0,30}[,;:—–-]|.*\\bgot\\s+${IT})\\s*(?:${done})\\s*[.!]*$`,
    "i"
  ),
  // "Your nut allergy has been noted."
  new RegExp(
    `^${OPENS}(?:your|the|that|this)(?:\\s+[\\w'’-]+){1,8}?\\s+(?:has|have)\\s+(?:now\\s+)?been\\s+(?:${done})\\s*[.!]*$`,
    "i"
  ),
  // "Saved: you prefer tea."
  new RegExp(`^(?:${done})\\s*:`, "i"),
  new RegExp(
    `\\b(?:(?!your)${IT}|${MEMORY}(?:\\s+(?:about|that|of)(?:\\s+[\\w'’]+){1,8}?)?)(?:['’]s|\\s+(?:is|are|was|were|has|have))(?:\\s+(?:now|been|all|already))*\\s+(?:${done})(?=\\s*(?:[.,!]|$)|\\s+(?:now|for\\s+(?:you|next|later)|(?:from|in|to)\\s+${MEMORY})\\b)`,
    "i"
  ),
]

const LASTING =
  "(?:from\\s+(?:now|here)\\s+on|going\\s+forward|in\\s+(?:the\\s+)?future)"

/** "Memory updated!", "Your preference about tea has been changed." and "Removed from memory." */
const recordOf = (done: string): RegExp =>
  new RegExp(
    `${OPENS}(?:(?:(?:your|my|that|this|the|all|an?|new)\\s+){0,3}(?:\\w+\\s+)?(?:memor(?:y|ies)|preferences?)(?:\\s+(?:about|for|of|on)(?:\\s+[\\w'’]+){1,8}?)?(?:\\s+(?:is|are|was|were|has|have|been|now|all)){0,3}\\s+(?:now\\s+|successfully\\s+){0,2}(?:${done})(?:\\s+now|\\s+to\\s+[^.!?]{1,40})?|(?:${done})\\s+(?:\\w+\\s+){0,3}?(?:from|in|to)\\s+(?:(?:my|your)\\s+)?(?:memor(?:y|ies)|preferences?))\\s*(?:[.!]*$|:)`,
    "i"
  )

const KEEPING =
  "not(?:ed|ing)|sav(?:ed|ing)|stor(?:ed|ing)|record(?:ed|ing)|memori[sz](?:ed|ing)|remember(?:ed|ing)|logg(?:ed|ing)|(?:written|writing|jott(?:ed|ing))\\s+(?:it|that|this)\\s+down"
const KEPT = [
  claimOf("note|save|store|record|log|memori[sz]e", KEEPING),
  // "I'll remember", "I'll keep that in mind", "I'll make a note"
  new RegExp(
    `(?:${WILL}|${OPENS}will\\s+)(?:remember|(?:not|never)\\s+forget|(?:keep|bear)\\s+(?:\\w+\\s+){0,4}in\\s+mind|(?:make|take|keep)\\s+(?:a\\s+)?note|write\\s+(?:it|that|this)\\s+down|(?:add|update|change)(?:\\s+\\w+){0,6}?\\s+${MEMORY})\\b`,
    "i"
  ),
  new RegExp(
    `(?:${HAVE}|${OPENS})(?:(?:kept|keeping)\\s+(?:\\w+\\s+){0,4}in\\s+mind|(?:made|making|taken|took|taking)\\s+(?:a\\s+)?note|(?:add|updat|chang|creat)(?:ed|ing)(?:\\s+\\w+){0,6}?\\s+${MEMORY})\\b`,
    "i"
  ),
  /\bI\s+won['’]t\s+forget\b/i,
  recordOf(`${KEEPING}|updated|added|changed|created|set`),
  new RegExp(
    `\\b(?:${KEEPING}|added)\\s+(?:to|in)\\s+my\\s+memor(?:y|ies)\\b`,
    "i"
  ),
  /\bcommit(?:ted|ting)?\s+(?:\w+\s+){1,4}to\s+(?:my\s+)?memory\b/i,
  /(?:['’]s|\b(?:is|are))\s+(?:now\s+|all\s+)?in\s+my\s+memor(?:y|ies)\b/i,
  // "Got it, short answers from now on."
  new RegExp(
    `^(?:got\\s+it|ok(?:ay)?|sure|noted|understood|will\\s+do)\\b[^.!?]*\\b${LASTING}\\s*[.!]*$`,
    "i"
  ),
  new RegExp(
    `\\b${LASTING}\\b[^.!?]*\\bI(?:['’]ll|\\s+will)\\b|\\bI(?:['’]ll|\\s+will)\\b[^.!?]*\\b${LASTING}\\b`,
    "i"
  ),
]

const FORGETTING =
  "forg(?:ot|otten|etting)|delet(?:ed|ing)|remov(?:ed|ing)|eras(?:ed|ing)|clear(?:ed|ing)|wip(?:ed|ing)|discard(?:ed|ing)"
const FORGOTTEN = [
  claimOf("forget|delete|remove|erase|discard", FORGETTING),
  new RegExp(
    `(?:${HAVE}forgotten|${WILL}forget)\\s+about\\b|${HAVE}(?:${FORGETTING})\\s+(?:everything|all|what)\\s+I\\s+(?:know|knew|remember(?:ed)?)\\b|${WILL}(?:(?:clear|wipe)(?:\\s+\\w+){0,6}?\\s+${MEMORY})\\b`,
    "i"
  ),
  new RegExp(
    `(?:${HAVE}|${OPENS})(?:dropp(?:ed|ing)|g(?:ot|otten|etting)\\s+rid\\s+of)(?:\\s+\\w+){0,6}?\\s+${MEMORY}\\b`,
    "i"
  ),
  recordOf(`${FORGETTING}|dropped|gone`),
  new RegExp(
    `\\b(?:${FORGETTING}|dropped|gone)\\s+(?:from|in)\\s+(?:my\\s+)?memory\\b`,
    "i"
  ),
  /\b(?:no\s+longer|not)\s+in\s+my\s+memor(?:y|ies)(?:\s+any\s*more)?\b/i,
  /\bI(?:['’]ll|\s+will)?\s+(?:no\s+longer|not|stop)\s+remember(?:ing)?\b|\bI\s+won['’]t\s+remember\b/i,
]

/** "Tell me what you like and I'll remember it" says what eido can do, and claims nothing. */
const HOW_TO =
  /\b(?:if|when(?:ever)?|once)\s+you\s+(?:\w+\s+)?(?:tell|type|say|write|want|add|give)\b|^(?:(?:you\s+can|just|please|simply)\s+)*(?:tell|type|say|write)\b/i

/** In an answer about something else, "the notes" are most often those of a meeting. */
const OF_MEMORY = /\b(?:memor(?:y|ies)|preferences?)\b/i

/** What somebody else said: "Kai wrote: I'll remember the keys". */
const QUOTED =
  /["“«][^"“«”»\n]*["”»]|(?<!\byou )\b(?:wrote|writes|said|says|asked)[ \t]*:[^\n]*|\b(?:message|e?mail|text|reply|note)\b[^.!?:\n]{0,40}:[^\n]*/giu

/** The sentences that eido says itself, without what a model decorates them with. */
const ownSentences = (text: string): string[] =>
  text
    .replace(QUOTED, " ")
    .replace(/[*_`]|\p{Extended_Pictographic}\uFE0F?/gu, "")
    .split(/(?<=[.!?])\s+|\n/)
    .map((sentence) => sentence.trim())

const says = (own: readonly RegExp[], anyone: readonly RegExp[]) => {
  return (text: string, asked: boolean): boolean =>
    ownSentences(text).some((sentence) => {
      const explained = sentence.search(HOW_TO)
      const claims =
        asked || OF_MEMORY.test(sentence) ? [...own, ...anyone] : own
      return claims.some((claim) => {
        const at = sentence.search(claim)
        return at !== -1 && (explained === -1 || at < explained)
      })
    })
}

/**
 * True when the text says that eido remembers, noted or saved something from now on. `asked`: the
 * owner's message was about that, so "Noted." and "It is saved." are about it too.
 */
export const claimsKept = says(KEPT, [
  ...doneOf(KEEPING),
  new RegExp(`${OPENS}done(?:\\s+now)?\\s*[.!]?$`, "i"),
])

/** The same for something forgotten or deleted. */
export const claimsForgotten = says(FORGOTTEN, [
  ...doneOf(`${FORGETTING}|dropp(?:ed|ing)|gone`),
  new RegExp(`\\bI\\s+no\\s+longer\\s+have\\s+${IT}\\b`, "i"),
])

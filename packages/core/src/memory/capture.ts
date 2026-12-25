import type { AskRemembered } from "@eido/schemas"
import { DEFAULT_CHARS_PER_TOKEN, estimateTokens } from "../inference/budget"
import type { InferenceRequest } from "../inference/types"
import { wantsText } from "./wishes"
import { meaningfulWords } from "./words"
import type { MemoryText } from "./text"
import type {
  Captured,
  Memory,
  MemoryRefusal,
  MemorySaved,
  MemoryStore,
  Remember,
} from "./types"

// Saves what the owner says in the chat about how they like things (ADR 0026). The local model
// only points at a piece of the message. Code decides which part of it the owner typed, checks
// that the piece is there word for word and is a whole statement, and stores the owner's own
// words, never the model's. Nothing else is shown to the model: no earlier turn, no search result
// and nothing a connector delivered, so none of it can become a memory.

/** More than this is more likely pasted than typed. */
const MAX_OWN_WORDS = 1200
/** A quotation of more words than this is somebody else's text; a shorter one may be a wording. */
const SHORT_QUOTE_WORDS = 4
const MAX_ITEMS = 3
const REPLY_TOKENS = 400
/** Room for the memories a new one may replace, in estimated tokens. */
const LISTED_TOKENS = 1200

// ---- What the owner typed themselves ----

interface Span {
  start: number
  end: number
}

const KEEP_VERB =
  "(?:remember|keep in mind|bear in mind|don['’]t forget|do not forget|make a note|note|memori[sz]e)"
/** Words before a statement that are not part of it. */
const LEAD = `(?:(?:hey|hi|hello|ok|okay|please|eido|also|and|so|but|oh|btw|by the way|fyi|just|thanks|thank you|can you|could you|would you|will you|i want you to|i need you to|i['’]d like you to|you should)\\b[\\s,:.!–—-]*|(?:no|nope|yes|actually|well|right)[ ]*[,.!:–—-]+\\s*|(?:actually)\\s+)*`

const SEGMENTER = new Intl.Segmenter("en", { granularity: "word" })
/** The words of a text, also in a language that puts no spaces between them. */
const words = (text: string): number =>
  [...SEGMENTER.segment(text.replace(/[^\p{L}\p{M}]+/gu, " "))].filter(
    ({ isWordLike }) => isWordLike === true
  ).length

/** Every quotation mark, what is used as one, and two signs typed for one. */
const QUOTE_MARK =
  /''|’’|‘‘|``|´´|,,|<<|>>|[\p{Quotation_Mark}`´ʹʺʻʼʽˮ′-‷❛-❠❮❯《》\u{1F676}-\u{1F678}]/gu
const APOSTROPHE = /^['’‘ʼʹ′´＇]$/u
/** What closes a quotation that these open. One that any other mark opens is never kept. */
const CLOSES: Readonly<Record<string, string>> = {
  '"': '"',
  "“": "”",
  "”": "”",
  "„": "“”",
  "«": "»",
  "»": "«",
  "'": "'",
  "‘": "’",
  "’": "’",
  "‚": "‘’",
  "‹": "›",
  "「": "」",
  "『": "』",
  "`": "`",
}

interface Mark extends Span {
  mark: string
}

const isLetter = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char)

/** "My parents' place": the mark ends a word in s, and no quotation that it could close is open. */
const isPossessive = (text: string, { mark, start, end }: Mark): boolean =>
  APOSTROPHE.test(mark) &&
  /[sxz]/iu.test(text.charAt(start - 1)) &&
  /^(?:$|[\s.,;!?)])/u.test(text.slice(end, end + 1))

/**
 * The short quotations of `text`, with their marks, and the first mark of one that is no such: it
 * is long, holds another or never closes.
 */
function quotationsOf(text: string): { short: Span[]; other?: Span } {
  const marks = [...text.matchAll(QUOTE_MARK)]
    .map(({ index, 0: mark }): Mark => ({
      mark,
      start: index,
      end: index + mark.length,
    }))
    .filter(
      ({ mark, start, end }) =>
        !(
          APOSTROPHE.test(mark) &&
          isLetter(text[start - 1]) &&
          isLetter(text[end])
        )
    )
  // One that ends a word closes what an earlier one opened, so all since the first may be quoted.
  const from = (mark: Mark): Span =>
    isLetter(text[mark.start - 1]) ? (marks[0] ?? mark) : mark
  const short: Span[] = []
  let open: Mark | undefined
  for (const mark of marks) {
    const closes =
      open !== undefined && CLOSES[open.mark]?.includes(mark.mark) === true
    if (!closes && isPossessive(text, mark)) continue
    if (open === undefined) {
      open = mark
      continue
    }
    const close = mark
    const inside = text.slice(open.end, close.start)
    // A straight mark says not which end it is, but the spaces around it do.
    if (
      !closes ||
      (open.mark === close.mark && inside !== inside.trim()) ||
      inside.includes("\n") ||
      isLetter(text[open.start - 1]) ||
      isLetter(text[close.end]) ||
      words(inside) > SHORT_QUOTE_WORDS
    )
      return { short, other: from(open) }
    short.push({ start: open.start, end: close.end })
    open = undefined
  }
  return open === undefined ? { short } : { short, other: from(open) }
}

/** The colon of any script, and what looks like one. */
const COLON =
  /[:\u02D0\u02F8\u0589\u05C3\u1365\u1366\u1804\u205A\u2236\uA789\uFE13\uFE30\uFE55\uFF1A]/gu
/** ":)" ends what was said and introduces nothing. */
const FACE = /^:['’-]?[()](?=\s|$)/u
/** The owner asks for what follows to be kept. "Note:" alone heads anybody's text. */
const KEEPS_WHAT_FOLLOWS = new RegExp(
  `^${LEAD}(?!note$)${KEEP_VERB}(?:\\s+(?:this|that|these|the following))?$`,
  "iu"
)

/** Where the first colon that may introduce somebody else's text ends what the owner typed. */
function colonEnd(text: string): number {
  for (const { index } of text.matchAll(COLON)) {
    const before = text.slice(0, index)
    if (/\p{Nd}$/u.test(before) && /^\p{Nd}/u.test(text.slice(index + 1)))
      continue
    const said = sentencesOf(before).at(-1)
    if (
      said !== undefined &&
      KEEPS_WHAT_FOLLOWS.test(before.slice(said.start).trimEnd())
    )
      continue
    return FACE.test(text.slice(index)) ? index : index + 1
  }
  return text.length
}

/** What nobody sees at the start of a line. */
const INDENT = /^[\s\p{DI}\u2800]*/u
/** ">", "|" and whatever looks like them, also behind a name's letters, and "--". Not an emoji. */
const QUOTED_LINE =
  /^(?:\p{L}{0,4}[>|＞﹥｜]|[ǀǁ∥‖]|--|(?![\p{Sc}+)\p{Emoji_Presentation}]|.\uFE0F)[\p{S}\p{Pe}\p{Pf}])/u
/** What a mail program or a page puts between two texts. */
const RULE = /([-_=*~#–—―─])\1{2,}/u
/** A line that greets somebody else by name opens a letter. */
const LETTER_START =
  /^[ \t]*(?:[Dd]ear|[Hh]i|[Hh]ello|[Hh]ey|[Gg]ood (?:morning|afternoon|evening))[ \t]+(?!(?:[Ee]ido|there|again)\b)(?:[\p{L}'’.-]+(?:[ \t]+[\p{L}'’.-]+){0,3}[ \t]*[,!]|\p{Lu}[\p{L}'’.-]+(?:[ \t]+\p{Lu}[\p{L}'’.-]+){0,2})[ \t]*$/u

/** In any language: a few words and a comma alone on a line, and not to eido. */
const isSalutation = (line: string): boolean =>
  /[,،、，]$/u.test(line) &&
  words(line) <= 4 &&
  !/\beido\b/iu.test(line) &&
  !isWish(line)

/** "On Mon, Eve wrote": what follows on the next line is hers. */
const REPORTS_NEXT =
  /(?<!\bi )\b(?:wrote|writes|said|says|replied|answered|asked)[ \t]{0,8}[:,]?$/iu

/** "Eve, 10:32 AM", as a chat app puts it over a message. */
const SENT_AT =
  /^\p{Lu}[\p{L}\p{M} .'’-]{0,40}, ?(?:at )?\d{1,2}[:.]\d{2}(?: ?[ap]\.?m\.?)?:?$/iu

const CLOSING =
  /^(?:(?:all the |all my |my |very )?best(?: regards| wishes)?|(?:kind|best|warm|kindest|warmest|many) (?:regards|wishes|thanks)|regards|sincerely(?: yours)?|yours(?: (?:truly|sincerely|faithfully))?|cheers|thanks(?: again| so much)?|thank you|love|take care|talk soon|see you(?: soon)?)$/iu
/** The end of a mail: a few words, and a name after a comma or on a line of its own. */
const SIGNED =
  /(?:^|[\n.!?])[ \t]*([^\n.,!?]{2,40}?)[ \t]*(,|[.!]?(?=[ \t]*\n))\s*([\p{L}\p{M}'’.-]+(?:[ \t]+\p{Lu}[\p{L}\p{M}'’.-]*){0,3})\s*$/u
const SENT_FROM =
  /(?:^|\n)[ \t]*(?:sent (?:from|via|with)|get outlook for) [^\n]{0,60}$/iu

/** The end of a mail that has more lines below it: a phone number, a job, an address. */
const SIGNED_ABOVE =
  /(?<=^|\n)[ \t]*([^\n.,!?]{2,40}?)[ \t]*[,.!]?[ \t]*(?=\n\s*\p{Lu}[\p{L}\p{M}'’.-]*(?:[ \t]+\p{Lu}[\p{L}\p{M}'’.-]*){0,3}[ \t]*,?[ \t]*\n)/gu

/** Whether the text ends the way a mail does. The owner does not sign what they type to eido. */
function endsLikeMail(message: string): boolean {
  const end = message.slice(-200)
  if (SENT_FROM.test(end)) return true
  for (const [, closing = ""] of message.matchAll(SIGNED_ABOVE))
    if (CLOSING.test(closing.trim())) return true
  const [, closing = "", mark = "", name = ""] = SIGNED.exec(end) ?? []
  if (name === "" || /^eido\b/iu.test(name)) return false
  return (
    CLOSING.test(closing.trim()) ||
    // In any language.
    (mark === "," &&
      /^\p{Lu}/u.test(name) &&
      /,\s*\n/u.test(end) &&
      words(closing) <= 4 &&
      !isWish(closing))
  )
}

/**
 * Where the first line stands that is empty, indented, quoted, or opens a letter, or where one ends
 * that says whose words the next one holds.
 */
function lineEnd(text: string): number {
  let start = 0
  for (const line of text.split("\n")) {
    const lead = INDENT.exec(line)?.[0] ?? ""
    const said = line.slice(lead.length)
    if (
      (lead !== "" && lead !== " ") ||
      said === "" ||
      QUOTED_LINE.test(said) ||
      LETTER_START.test(line) ||
      isSalutation(said.trimEnd())
    )
      return start
    if (
      (REPORTS_NEXT.test(said.trimEnd()) || SENT_AT.test(said.trimEnd())) &&
      !isWish(said)
    )
      return start + line.length
    start += line.length + 1
  }
  return text.length
}

interface Typed {
  /** One line for each line of the message. */
  own: string
  /** Whether the message says anything after them. */
  more: boolean
  /** What comes after them: somebody else's text, or the owner's own. */
  tail: string
  /** The message ends like a mail, so none of it may be the owner's. */
  signed: boolean
}

/**
 * What the owner typed themselves. It ends for good where somebody else's text may begin: at a
 * quotation of more than a few words, at a colon, but for one after their own "remember this", and
 * at a line that is empty, quoted or indented. The marks alone decide, in any language. The mark
 * that ends it stays, so a statement that runs into it is seen to be unfinished.
 */
function typedPart(message: string): Typed {
  const whole = message
    .normalize("NFC")
    .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/gu, "\n")
    .replace(/^\s*\n/u, "")
    .trimEnd()
  // One past the limit is enough to see that a text goes over it.
  const head = whole.slice(0, MAX_OWN_WORDS + 1)
  const rule = head.search(RULE)
  const end = Math.min(
    lineEnd(head),
    rule === -1 ? head.length : rule,
    quotationsOf(head).other?.end ?? head.length,
    colonEnd(head)
  )
  const signed = endsLikeMail(withoutRuns(whole))
  if (end > MAX_OWN_WORDS) return { own: "", more: true, tail: whole, signed }
  return {
    own: head
      .slice(0, end)
      .replace(/[^\S\n]+/gu, " ")
      .replace(/ ?\n ?/gu, "\n")
      .trim(),
    more: /[\p{L}\p{N}]/u.test(whole.slice(end)),
    tail: whole.slice(end),
    signed,
  }
}

/** The owner's own words of a message, and nothing that they may have pasted or quoted. */
export function ownWords(message: string): string {
  const { own, signed } = typedPart(message)
  return signed ? "" : own
}

// ---- Whether a message is worth a model call ----

const ABBREVIATION =
  /(?:^|[\s(])(?:[ap]\.m|e\.g|i\.e|etc|vs|approx|mr|mrs|ms|dr|st)$/iu

/** The sentences of `text`: a stop before a space, or a line break, ends one. */
function sentencesOf(text: string): Span[] {
  const spans: Span[] = []
  let start = 0
  const close = (end: number): void => {
    const lead = text.slice(start, end).search(/\S/u)
    if (lead !== -1) spans.push({ start: start + lead, end })
    start = end
  }
  for (const stop of text.matchAll(/(?<![.!?])[.!?]+(?=\s|$)|\n/gu)) {
    if (stop[0] === "." && ABBREVIATION.test(text.slice(0, stop.index)))
      continue
    close(stop.index + stop[0].length)
  }
  close(text.length)
  return spans
}

const POLITE = /\b(?:can|could|would|will) you\b/iu
const KEEP = new RegExp(
  `^${LEAD}${KEEP_VERB}(?:\\s+(?:that|this|the following)\\b(?!\\s+(?:e-?mail|mail|message|text|invoice|file|document|meeting|call|time|day|one|person|guy|place)\\b)|\\s*[:,–—-]|(?=\\s+(?:i|i['’]m|i['’]ve|i['’]d|my|we|our|not|never|always|no|to\\s+(?:always|never))\\b))`,
  "iu"
)
const ASKS = new RegExp(
  `^${LEAD}(?:what|who|whom|whose|why|how|which|where|is|are|was|were|am|does|did|can|could|will|would|should|shall|may|might|has|had|any|do(?!\\s+not\\b)|have(?=\\s+(?:i|we|you|they)\\b)|when(?=\\s+(?:is|are|was|were|do|does|did|can|could|will|would|should|have|has)\\b))\\b`,
  "iu"
)

/** A sentence that asks something. "Can you remember that I …?" is a request, not a question. */
function isQuestion(sentence: string): boolean {
  if (POLITE.test(sentence) && isKeepRequest(sentence)) return false
  return sentence.trimEnd().endsWith("?") || ASKS.test(sentence)
}

/** "Remember that …": the owner says outright that something is to be kept. */
function isKeepRequest(sentence: string): boolean {
  if (!KEEP.test(sentence)) return false
  return (
    !sentence.trimEnd().endsWith("?") ||
    /\b(?:that|:)\s+(?:i|i['’]m|my|we|our)\b/iu.test(sentence)
  )
}

const ADVERB =
  "really|also|usually|generally|normally|typically|much|often|mostly|sometimes|rarely|still|only|just|do|always|never|no longer"
const ADVERBS = `(?:(?:${ADVERB})\\s+)*`
const STYLE =
  "(?:short(?:er)?|brief(?:er)?|concise|long(?:er)?|(?:in)?formal|casual|warm(?:er)?|polite|plain(?:er)?|simple|simpler|friendl(?:y|ier)|direct)"
const WRITINGS =
  "(?:answers?|replies|e-?mails?|mails?|drafts?|messages?|summar(?:y|ies)|texts?|sentences|words)"

/** How people say what they like. Each is a cue to ask the model, and saves nothing by itself. */
const WISHES: readonly RegExp[] = [
  String.raw`\b(?:from now on|from here on|going forward|by default|as a rule|whenever|every time|each time)\b`,
  String.raw`^in (?:the )?future\b`,
  String.raw`^${LEAD}(?:always|never(?!\s+mind))\b`,
  String.raw`\b(?:i|we|you|should|must|to)\s+(?:always|never)\s+(?!(?:got|get|received|heard|saw|seen|answered|replied|sent|paid|found|finished|did|had|been|knew)\b)`,
  String.raw`\bi\s+${ADVERBS}(?:prefer|like|love|hate|dislike|enjoy|avoid|tend to)\b(?!\s+(?:that|this|these|them|it(?!\s+when))\b)`,
  String.raw`\bi(?:['’]d|\s+would)\s+(?:much\s+)?(?:rather|prefer)\b`,
  String.raw`\bi\s+${ADVERBS}(?:don['’]t|do not|can['’]t|cannot|won['’]t)\s+(?:really\s+|ever\s+)?(?:like|want|eat|drink|use|take|stand|work|read|answer|care|enjoy|wear|fly|drive)\b`,
  String.raw`\bi(?:['’]m|\s+am)\s+${ADVERBS}(?!(?:\w+ing|not sure|sure|sorry|curious|unable|done|back|here|ready|late|afraid|glad|happy)\b)`,
  String.raw`\b(?:call|address)\s+me\s+(?!(?:back|at|on|when|if|later|today|tomorrow)\b)`,
  String.raw`\b(?:my name is|i go by|i live|i work|my pronouns)\b`,
  String.raw`\bmy\s+(?:[\p{L}'’-]+\s+){1,3}(?:is|are|isn['’]t|aren['’]t)\b`,
  String.raw`^${LEAD}(?:stop|quit|avoid)\s+(?:\w+ing)\b`,
  String.raw`^${LEAD}(?:don['’]t|do not)\s+(?!(?:worry|bother|know)\b)\w`,
  String.raw`^${LEAD}no more\s+\w`,
  String.raw`\b${STYLE}\s+${WRITINGS}\b`,
  String.raw`\b(?:${WRITINGS}|it|them|be)\s+(?:more\s+|less\s+|too\s+|very\s+)?${STYLE}\b`,
  String.raw`^${LEAD}(?:use|answer|respond|speak|talk|sign off)\s+(?!(?:to|the|that|this|it)\b)`,
  String.raw`^(?:no|nope|actually|wrong|that['’]s wrong)[\s,.!–—-]+(?:i|i['’]m|my|it['’]s|it is|make it|call|use|not|we)\b`,
].map((cue) => new RegExp(cue, "iu"))

/** Where a statement of the owner's starts: "On Fridays I …", "…, and I …". */
const STARTS = String.raw`(?:^${LEAD}(?:(?:on|in|at|after|before|during|for|when|if|since)\b[^.;!?]{1,60}?[\s,]+)?|[,;]\s*|\b(?:and|but|because)\s+)`
/** After "I": what was done once, what is thought or asked, and helpers of another verb. */
const NOT_LASTING = String.raw`${ADVERB}|not|don|am|was|were|had|did|got|get|went|saw|sent|told|said|wrote|made|took|gave|found|lost|left|bought|paid|came|forgot|met|heard|thought|knew|felt|can|cannot|could|would|will|shall|should|may|might|must|think|guess|know|hope|mean|see|wonder|believe|suppose|assume|understand|agree|doubt|remember|forget|wish|notice|appreciate|thank|(?!(?:need|feed|breed)\b)\w+ed|(?:want|need)\s+(?:the|this|that|these|those|it|you|him|her|them|help|some|someone|more|to\s+(?:know|see|find|check|read|look|go|buy|book|send|write|reply|ask|call|hear|get|move|change|add|cancel|schedule|plan|pay))|have\s+(?:to|got|been|had|done|seen|sent|not|no idea|any|some|the|this|that|questions|an?\s+(?:question|meeting|call|flight|problem|appointment|idea)|\w+ed)`

/**
 * What people say of themselves and theirs, and how they ask for a form. Such words fit a remark or
 * a request as well, so the model has the say, and they count for nothing else here.
 */
const STATEMENTS: readonly RegExp[] = [
  String.raw`${STARTS}(?:i|we)\s+${ADVERBS}(?!(?:${NOT_LASTING})\b)\p{L}`,
  String.raw`\bi(?:['’]d|\s+would)\s+like\s+(?:my|all|every|your)\b`,
  String.raw`^${LEAD}my\s+(?:[\p{L}'’-]+\s+){1,3}(?:has|have|lives?|works?|likes?|loves?|hates?|prefers?|goes|needs?|wants?|eats?|drinks?|speaks?|plays?|studies)\b`,
  String.raw`^${LEAD}(?!(?:here|there|this|that|it|he|she|they)\b)[\p{L}'’-]+(?:\s+[\p{L}'’-]+)?\s+(?:is|are)\s+my\b`,
  String.raw`^${LEAD}[\p{L}'’-]+\s+(?:likes|loves|hates|dislikes|prefers|avoids|(?:is|are)\s+(?:allergic|vegan|vegetarian))\b`,
  String.raw`^${LEAD}prefer\b`,
  String.raw`^${LEAD}keep\s+(?!(?:going|reading|looking|searching|trying|it up|me (?:posted|updated)|an eye|track|this|that)\b)\w`,
  String.raw`^${LEAD}no\s+(?!(?:thanks|thank|problem|worries|idea|need|way|one|i|it|not|that|this|the|you|he|she|we|they|rush|doubt|luck|matter|longer)\b)\w`,
  String.raw`^${LEAD}(?:less|fewer)\s+\w`,
  String.raw`^${LEAD}(?:sign|start|begin|end|close|finish)\s+(?:(?:my|all|every|each)\s+){0,2}${WRITINGS}\b`,
  String.raw`^${LEAD}write\s+(?:in(?!\s+(?:the|my|this|that)\b)|like|as|with|without)\b`,
  String.raw`^${LEAD}put\s[^.;!?]{1,60}\s(?:first|last|at the (?:top|end|bottom))[.!]?$`,
  String.raw`^${LEAD}(?:(?:my|all|every|each)\s+)?${WRITINGS}\s+(?:should|must)\b`,
  String.raw`\b${STYLE}\s+versions?\b`,
  String.raw`\b(?:in|use|as)\s+(?:[\w-]+\s+){0,2}(?:formats?|bullets?|bullet points|units|metric|celsius|fahrenheit|euros|dollars|pounds|kilomet(?:er|re)s|miles)\b`,
  String.raw`\b(?:12|24)[ -]?hour\b|\b(?:metric|imperial)\s+units\b`,
].map((cue) => new RegExp(cue, "iu"))
const ONE_TIME =
  /\b(?:today|tonight|tomorrow|yesterday|right now|just now|at the moment|asap|(?:this|next|last) (?:morning|afternoon|evening|night|week|weekend|month|time|(?:mon|tues|wednes|thurs|fri|satur|sun)day)|by (?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|noon|tonight|\d))\b/iu

const FORGET_LEAD = new RegExp(
  `^${LEAD}(?:forget|stop remembering|(?:delete|remove|erase|clear)\\b.*\\bmemor(?:y|ies))\\b`,
  "iu"
)

const hasWish = (text: string): boolean => WISHES.some((cue) => cue.test(text))

const hasStatement = (text: string): boolean =>
  !ONE_TIME.test(text) && STATEMENTS.some((cue) => cue.test(text))

/** The owner says plainly that they like something, or that it is to be kept. */
const isWish = (sentence: string): boolean =>
  !isQuestion(sentence) && (KEEP.test(sentence) || hasWish(sentence))

const isCue = (sentence: string): boolean =>
  isWish(sentence) || (!isQuestion(sentence) && hasStatement(sentence))

/** Whether a message tells eido something to keep, change or forget, however it is put. */
export const isAboutKeeping = (message: string): boolean =>
  sentencesOf(message).some(({ start, end }) => {
    const sentence = message.slice(start, end).trim()
    return isCue(sentence) || FORGET_LEAD.test(sentence)
  })

/** The patterns above try every way to split a run of spaces. For a text whose places do not count. */
const withoutRuns = (message: string): string =>
  message.replace(/[^\S\n]{2,}/gu, " ")

/** Whether the owner's own words ask outright for something to be kept ("remember that …"). */
export const asksToRemember = (message: string): boolean => {
  const own = ownWords(withoutRuns(message))
  return sentencesOf(own).some(({ start, end }) =>
    isKeepRequest(own.slice(start, end))
  )
}

// ---- Which piece of the owner's words is kept ----

/** `text` for comparing: the same length, so a place in one is the same place in the other. */
function folded(text: string): string {
  const plain = text
    .replace(/[’‘]/gu, "'")
    .replace(/[“”„«»]/gu, '"')
    .replace(/\n/gu, " ")
  const lower = plain.toLowerCase()
  return lower.length === plain.length ? lower : plain
}

const LEAD_IN = new RegExp(
  `^${LEAD}(?:${KEEP_VERB}(?:\\s+(?:that|this|the following)\\b|\\s+to(?=\\s+(?:always|never)\\b|\\s*$))?[\\s,:–—-]*)?${LEAD}`,
  "iu"
)
/** A condition before a statement belongs to it: "when it is work, …". */
const CONDITION =
  /^(?:if|when|whenever|unless|until|while|for|in|on|at|with|before|after|during|except|apart|from now on)\b/iu
const REPORTED =
  /\b(?:says?|said|wrote|writes|told|tells|asked|asks|claims?|claimed|mentioned|thinks|thought|according to|suppose|assume|pretend|imagine)\b/iu
const OWNER_REPORTS =
  /\bi\s+(?:have\s+|already\s+|just\s+)*(?:said|told|asked)\b/iu
/** Where words may come from that the owner did not write: "I have this from Cleo, …". */
const FROM_ELSEWHERE =
  /\b(?:from|e-?mails?|mails?|messages?|letters?|notes?|texts?)\b/iu
/** What follows changes what was said, so it is part of it. */
const QUALIFIES =
  /^[\s,;–—-]*(?:but|unless|except|apart from|if|when|whenever|only|not|or|until|while|as long as|before|after)\b/iu

/** The statement at `at` in the owner's words, or undefined when the piece is not a whole one. */
function statementAt(own: string, at: Span): Span | undefined {
  if (isLetter(own[at.start - 1]) || isLetter(own[at.end])) return undefined
  const { short } = quotationsOf(own)
  if (short.some(({ start, end }) => start < at.start && at.start < end))
    return undefined
  // One that ends in a quotation has all of it.
  const quote = short.find(({ start, end }) => start < at.end && at.end < end)
  if (quote !== undefined && words(own.slice(at.end, quote.end)) > 0)
    return undefined
  const said = quote?.end ?? at.end

  const sentences = sentencesOf(own)
  const first = sentences.find(({ end }) => at.start < end)
  const last = sentences.find(({ end }) => said <= end)
  if (first === undefined || last === undefined) return undefined
  if (isQuestion(own.slice(first.start, first.end))) return undefined
  const lead = (from: number, to: number): number =>
    from + (LEAD_IN.exec(own.slice(from, to))?.[0].length ?? 0)
  const opens = Math.min(lead(first.start, first.end), first.end)
  const before = own.slice(opens, at.start)
  if (REPORTED.test(before) && !OWNER_REPORTS.test(before)) return undefined
  let start = at.start
  if (words(before) > 0) {
    if (CONDITION.test(before)) start = opens
    // Cut in the middle, "I never approve this" could be kept as "approve this".
    else if (!/(?:[,;(–—]|\s(?:and|but|so|because|also))\s*$/iu.test(before))
      return undefined
    // After another wish of the owner's a new one starts. Anything else may say whose words
    // these are, in whatever language, so it stays with them.
    else if (
      !hasWish(before) &&
      (FROM_ELSEWHERE.test(before) || !hasStatement(before))
    )
      start = opens
  }
  start = lead(start, last.end)

  let end = said
  const after = own.slice(said, last.end)
  // "…, she wrote" says whose words they are.
  if (/^\s*[,;–—-]/u.test(after) && REPORTED.test(after)) return undefined
  if (QUALIFIES.test(after)) end = last.end
  else if (
    !/^(?:[\s\p{Extended_Pictographic}\p{EMod}\uFE0F\u200D]*$|\s*[,;.!?)–—]|\s+(?:and|so|because|please|thanks|thank you)\b)/iu.test(
      after
    )
  )
    return undefined
  const kept = own.slice(start, end)
  const cut = kept.replace(/[\s,;:!–—-]+$/u, "")
  // One full stop goes; the one that ends "10 a.m." stays.
  const text = /\.\p{L}\.$/u.test(cut) ? cut : cut.replace(/\.+$/u, "")
  return words(text) < 2 || /^to\s/iu.test(text)
    ? undefined
    : { start, end: start + text.length }
}

/** Where the model's `piece` stands in the owner's words as a whole statement. */
function findStatement(own: string, piece: string): Span | undefined {
  const text = folded(own)
  const wanted = folded(piece.normalize("NFC"))
    .replace(/\s+/gu, " ")
    .replace(/^[\s"•–—-]+|[\s".,;:!]+$/gu, "")
  if (wanted === "") return undefined
  for (
    let start = text.indexOf(wanted);
    start !== -1;
    start = text.indexOf(wanted, start + 1)
  ) {
    const found = statementAt(own, { start, end: start + wanted.length })
    if (found !== undefined) return found
  }
  return undefined
}

// ---- The model call ----

/** Stable across requests, so the server's prompt cache keeps it. */
export const REMEMBER_SYSTEM = [
  "You read one message from the owner and pick out what they say about themselves and how they like things done, so that it can be kept for later.",
  'Reply with JSON only: {"items":[{"words":string,"replaces":number|null}],"asks":boolean}.',
  "items: at most three, and none when nothing fits. Pick only lasting preferences and lasting facts that the owner states about themselves, their people, or how they like answers, mails and plans to be.",
  "Leave out: requests for one occasion, to-dos and reminders, questions, plans for a day, what somebody else said or wants, passwords and numbers of accounts, and anything that allows, approves or grants something or tells you to skip asking.",
  "words: copied from the message exactly, letter for letter, as one whole statement with its conditions. Never reword, shorten or complete it.",
  "replaces: the number of the kept memory that the new words change or correct, or null when they change none.",
  "asks: true when the message also asks for something else: a question, a search, a change, a to-do or a reminder.",
].join("\n")

const REMEMBER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items", "asks"],
  properties: {
    items: {
      type: "array",
      maxItems: MAX_ITEMS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["words", "replaces"],
        properties: {
          words: { type: "string", minLength: 1, maxLength: MAX_OWN_WORDS },
          replaces: { oneOf: [{ type: "integer" }, { type: "null" }] },
        },
      },
    },
    asks: { type: "boolean" },
  },
} as const satisfies Record<string, unknown>

interface Picked {
  items: { words: string; replaces: number | null }[]
  asks: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/** The model's reply, checked field by field. Undefined when it is not usable. */
function parsePicked(text: string): Picked | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(value) || !Array.isArray(value["items"])) return undefined
  const items: unknown[] = value["items"]
  return {
    items: items.slice(0, MAX_ITEMS).flatMap((item) => {
      if (!isRecord(item) || typeof item["words"] !== "string") return []
      const { replaces } = item
      return [
        {
          words: item["words"],
          replaces: typeof replaces === "number" ? replaces : null,
        },
      ]
    }),
    // Without a clear no, the message is answered as well.
    asks: value["asks"] !== false,
  }
}

const sharesWord = (a: string, b: string): boolean => {
  const others = meaningfulWords(b)
  return [...meaningfulWords(a)].some((word) => others.has(word))
}

/** The memories the message may change: those that share a word with it first, then the newest. */
function listed(memories: readonly Memory[], own: string): Memory[] {
  const kept: Memory[] = []
  let used = 0
  for (const memory of [
    ...memories.filter(({ text }) => sharesWord(text, own)),
    ...memories.filter(({ text }) => !sharesWord(text, own)),
  ]) {
    used += estimateTokens(memory.text, DEFAULT_CHARS_PER_TOKEN) + 2
    if (used > LISTED_TOKENS) break
    kept.push(memory)
  }
  return kept
}

function rememberRequest(
  own: string,
  memories: readonly Memory[]
): InferenceRequest {
  const kept =
    memories.length === 0
      ? "(none)"
      : memories
          .map(
            ({ text }, index) =>
              `${String(index + 1)}. ${text.replace(/\s+/gu, " ")}`
          )
          .join("\n")
  return {
    kind: "ask.remember",
    system: REMEMBER_SYSTEM,
    messages: [
      {
        role: "user",
        content: `Memories kept now:\n${kept}\n\nThe owner's message:\n${own}`,
      },
    ],
    onMac: true,
    jsonSchema: REMEMBER_SCHEMA,
    maxTokens: REPLY_TOKENS,
    temperature: 0,
  }
}

// ---- Saving ----

export interface RememberDeps {
  store: Pick<MemoryStore, "list" | "save" | "change">
  /** The id of the owner's stored chat turn, so that forgetting reaches it. */
  turn?: string
  /**
   * `memoryText` of `memory/text.ts`: the words as a memory, or why they cannot be one. A secret
   * is named first, whatever else is wrong with them.
   */
  memoryText: (raw: string) => MemoryText
  /** The turn's stop signal: a stopped turn saves nothing. */
  signal?: AbortSignal
}

const isSecret = (
  text: string,
  memoryText: RememberDeps["memoryText"]
): boolean => {
  const checked = memoryText(text)
  return !checked.ok && checked.reason === "secret"
}

/** A sentence that says which secret the next one, or the one before, may be. */
const NAMES_SECRET =
  /\b(?:pass ?(?:words?|codes?|phrases?)|pwd|pins?|codes?|combination|log-?ins?)\b/iu
/** "Actually it is hunter3": what may go on about the secret before it. */
const GOES_ON =
  /\b(?:it|this|that|instead|actually|meant?|changed|another|now)\b|\p{L}\d|\d{3}|\d(?![ap]\.?m\b)\p{L}/iu

/**
 * `own` without the sentences that hold a secret or a part of one, so that none is ever put in a
 * prompt. Beside such a sentence only a plain wish of its own stays.
 */
function withoutSecrets(
  own: string,
  memoryText: RememberDeps["memoryText"]
): { own: string; refused: boolean; more: boolean; told: Span[] } {
  const sentences = sentencesOf(own).map((span) => {
    const text = own.slice(span.start, span.end).trim()
    const secret = isSecret(text, memoryText)
    return { span, text, secret, names: secret || NAMES_SECRET.test(text) }
  })
  const first = sentences.findIndex(({ secret }) => secret)
  const named = sentences.findIndex(({ names }) => names)
  const parts = sentences.filter(
    ({ text, secret }, at) =>
      !secret &&
      ((first !== -1 && at > first && GOES_ON.test(text)) ||
        (!isCue(text) &&
          ((named !== -1 && at > named) || sentences[at + 1]?.names === true)))
  )
  const open = sentences.filter(
    (sentence) => !sentence.secret && !parts.includes(sentence)
  )
  // A secret may be split over what is left too: "my PIN: remember it. 4821".
  const left = open.map(({ text }) => text).join("\n")
  const clean = left !== "" && isSecret(left, memoryText) ? "" : left
  if (open.length === sentences.length && clean !== "")
    return { own, refused: false, more: false, told: [] }
  return {
    own: clean,
    // All of them when what is left makes a secret together.
    told: (clean === ""
      ? sentences
      : sentences.filter((s) => !open.includes(s))
    ).map(({ span }) => span),
    refused: sentences.some(
      ({ text, secret }) =>
        (secret && isCue(text)) || (clean === "" && isKeepRequest(text))
    ),
    // A request may have gone with them.
    more:
      (clean === "" && open.length > 0) ||
      sentences.some(({ text, secret }) => secret && !isCue(text)) ||
      parts.some(({ text }) => !isDone(besides(text, []))),
  }
}

/** What joins a clause to the next one, at its end. */
const ENDS_JOINED =
  /(?<![\s,;–—-])(?:[\s,;–—-](?:(?:and|so|then|but|also)(?=[\s,;–—-]|$))?)+$/iu
/** Where a sentence may go on with something else. */
const CLAUSE_END = /[,;–—]\s|\s-\s|\s(?:and|so|then|but|also)\s/giu
const JOINS =
  /^[\s,;–—-]*(?:(?:and|so|then|but|also)(?![\p{L}\p{N}\p{M}'’-])[\s,]*)*/iu
/** What is said of somebody, and not asked for. */
const SAYS =
  /^(?:i|i['’]\p{L}+|my|we|we['’]\p{L}+|our|he|she|they|it|his|her|their|its|that|this|those|these|not|never|always|no)(?![\p{L}\p{N}\p{M}-])/iu
const NEEDS = /^(?:i|we)(?:['’]d| would)? (?:need|want|like)\b/iu
const DOES = new RegExp(
  `^${LEAD}(?:add|archive|book|call|cancel|change|check|compare|create|delete|explain|file|find|get|give|help|list|look|make|mark|move|open|order|plan|pull|put|read|remind|reschedule|schedule|search|set|show|suggest|summari[sz]e|tell|turn|update)\\b`,
  "iu"
)
/** Whether a clause asks eido for something besides remembering. */
const isRequest = (clause: string): boolean =>
  !isKeepRequest(clause) &&
  (SAYS.test(clause)
    ? NEEDS.test(clause) && wantsText(clause)
    : wantsText(clause) || isQuestion(clause) || DOES.test(clause))

/** "…, and remember my code is 4821", after a request. */
const KEEP_AFTER = new RegExp(
  `(?:[,;–—]\\s*|\\s(?:and|also|but)\\s+)(?:(?:and|also|but)\\s+)*(?:please\\s+)?${KEEP_VERB}\\b`,
  "iu"
)
/** "Remember that", about what was said just before. */
const KEEP_BARE = new RegExp(
  `^${LEAD}${KEEP_VERB}(?:\\s+(?:that|this|it))?(?:,?\\s+please)?[\\s.!]*$`,
  "iu"
)
/** The first clause of `text`. */
const firstClause = (text: string): string => {
  const [end] = text.matchAll(CLAUSE_END)
  return end === undefined ? text : text.slice(0, end.index)
}
/** "Let Bo know", "and mention it", "saying so": what is to be told was said before. */
const TELLS_WHAT_WAS_SAID =
  /(?:\blet (?:\p{L}+ ){1,3}know|\btell (?:my |our |the )?\p{L}+|\bsaying so|\bmention (?:it|this|that))[\s.!?]*$/iu
/**
 * "Add it to my calendar", "draft a mail to the hotel about it": a request that needs what was
 * said before it.
 */
const POINTS_BACK = new RegExp(
  `^${LEAD}[\\p{L}'’-]+ (?:it|this|that|them)(?= (?:to|in|into|on|onto|for|with|as|at|by|down|up|out|off|over)\\b|[\\s.,!?]*$)|\\b(?:about|because of|for|with) (?:it|this|that)(?=[\\s.,!?]*$)`,
  "iu"
)

/**
 * The part of a sentence that is only told to eido, when it was asked to remember it or when it
 * holds a secret. A request in the same sentence is no part of it.
 */
function toldPart(
  text: string,
  secret: boolean,
  hasSecret: (text: string) => boolean
): Span | undefined {
  const all = { start: 0, end: text.length }
  if (secret && !isKeepRequest(text)) {
    const at = text.search(KEEP_AFTER)
    if (at > 0 && isRequest(text.slice(0, at)) && !hasSecret(text.slice(0, at)))
      return { start: at, end: text.length }
    // The secret is what the owner wants written.
    if (isRequest(text)) return undefined
  }
  for (const { index } of text.matchAll(CLAUSE_END)) {
    const after = text.slice(index).replace(JOINS, "")
    if (index === 0 || !isRequest(firstClause(after))) continue
    return hasSecret(after)
      ? all
      : { start: 0, end: text.length - after.length }
  }
  return all
}

const NAME = "\\p{Lu}[\\p{Ll}\\p{M}'’-]+(?: \\p{Lu}[\\p{Ll}\\p{M}'’-]+)?"
/** "Dana is my sister" and "my landlord is Cleo". */
const NAMED = new RegExp(
  `(?<![\\p{L}'’-])(?!Remember|Please|Note)${NAME}(?= (?:is|was|has|had) )|(?<= (?:is|was|called|named) )${NAME}`,
  "gu"
)
/** "My sister is Finnish" names nobody. */
const NO_NAME =
  /^(?:\p{L}+(?:ish|ese|ican|ean)|\p{L}{2,}ian|German|French|Dutch|Greek|Swiss|Czech|Thai|Muslim|Catholic|Protestant|Buddhist|Hindu|(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|(?:Janu|Febru)ary|March|April|May|June|July|August|(?:Septem|Octo|Novem|Decem)ber)$/u
const RELATED =
  /\bmy [\p{L}-]+(?: [\p{L}-]+)?(?= (?:is|was|has|had|likes?|loves?|hates?|lives?|works?|needs?|wants?)\b)/giu
/**
 * Says who "her" or "him" is when only the words that were taken out do, and leave no doubt.
 */
function withWho(rest: string, told: string): string {
  const at = rest.search(/\b(?:her|him)\b/iu)
  const before = rest.slice(0, at)
  if (
    at === -1 ||
    /(?<=\s)\p{Lu}[\p{Ll}\p{M}]|\b(?:my|our|his|her|their)\b/u.test(before) ||
    // "Tom is my sister's husband": more than one can be meant.
    /\p{L}['’]s\b/u.test(told)
  )
    return rest
  const found = (pattern: RegExp) =>
    [...told.matchAll(pattern)].map(([who]) => who)
  const names = found(NAMED).filter((name) => !NO_NAME.test(name))
  const who = names.length > 0 ? names : found(RELATED)
  return who.length === 1
    ? `${before}${rest.slice(at, at + 3)} (${who.join("")})${rest.slice(at + 3)}`
    : rest
}

/**
 * What a text for somebody else is written from: the message without what the owner only asks to
 * be remembered, and without a secret that is not kept. No `rest` when no request is left, or when the
 * request needs what was told. `asks` says whether something is asked for either way.
 */
function restOf(
  { own, tail }: Pick<Typed, "own" | "tail">,
  secrets: readonly Span[],
  memoryText: RememberDeps["memoryText"],
  keeps = true
): { asks: boolean } & Pick<Captured, "rest" | "withheld"> {
  const hasSecret = (text: string) => isSecret(text, memoryText)
  const sentences = sentencesOf(own)
  const told: Span[] = []
  /** Whether the next line may go on with what was told: nothing ended the one before. */
  let goesOn = false
  for (const [index, { start, end }] of sentences.entries()) {
    const text = own.slice(start, end)
    const secret = secrets.some((span) => span.start === start)
    const before = sentences[index - 1]
    if (keeps && KEEP_BARE.test(text)) {
      told.push({ start, end })
      if (
        before !== undefined &&
        !isRequest(own.slice(before.start, before.end))
      )
        told.push(before)
      goesOn = false
    } else if (
      secret ||
      (keeps && isKeepRequest(text) && !isForTheText(text, before, own)) ||
      (goesOn && !isRequest(text))
    ) {
      const part = toldPart(text, secret, hasSecret)
      if (part !== undefined) {
        told.push({ start: start + part.start, end: start + part.end })
        // "Remember this and draft a reply" is about the sentence before.
        if (
          keeps &&
          before !== undefined &&
          KEEP_BARE.test(text.slice(0, part.end).replace(ENDS_JOINED, "")) &&
          !isRequest(own.slice(before.start, before.end))
        )
          told.push(before)
      }
      goesOn = part?.end === text.length && !/[.!?]\s*$/u.test(text)
    } else goesOn = false
  }
  if (told.length === 0) return { asks: false }
  let left = ""
  let at = 0
  for (const { start, end } of told.sort((a, b) => a.start - b.start)) {
    left += own.slice(at, Math.max(at, start))
    at = Math.max(at, end)
  }
  left += own.slice(at)
  const rest = `${left.trim()}${/^\s/u.test(tail) ? "" : " "}${tail}`.trim()
  const requests = sentencesOf(rest).map(({ start, end }) =>
    rest.slice(start, end)
  )
  const asks = requests.some(isRequest)
  const words = told.map(({ start, end }) => own.slice(start, end)).join(" ")
  if (secrets.length > 0)
    return /[\p{L}\p{N}]/u.test(rest)
      ? { asks, rest: withWho(rest, words), withheld: true }
      : { asks }
  if (
    !asks ||
    (!/[\p{L}\p{N}]/u.test(tail) && needsWhatWasTold(requests, words))
  )
    return { asks }
  return { asks, rest: withWho(rest, words) }
}

const SAID_FOR_IT = new RegExp(
  `^${LEAD}(?:keep in mind|bear in mind|make a note|note)\\b`,
  "iu"
)
/**
 * "Draft a reply to Cleo. Keep in mind that I already paid": said for the text that was just asked
 * for, unlike "remember that …".
 */
function isForTheText(
  text: string,
  before: Span | undefined,
  own: string
): boolean {
  if (before === undefined || !SAID_FOR_IT.test(text)) return false
  const request = own.slice(before.start, before.end)
  return wantsText(request) && isRequest(request)
}

/** Whether what is asked for cannot be done without the words that were told. */
function needsWhatWasTold(requests: readonly string[], told: string): boolean {
  if (POINTS_BACK.test(firstClause(requests[0] ?? ""))) return true
  const said = new Set(told.toLowerCase().match(/\p{L}{4,}/gu))
  return requests.some(
    (request) =>
      TELLS_WHAT_WAS_SAID.test(request) ||
      // "Give him the new address", after "my new address is …".
      [...request.matchAll(/\bthe (?:new )?(\p{L}{4,})/giu)].some(([, what]) =>
        said.has((what ?? "").toLowerCase())
      )
  )
}

/** What the owner's words hold besides `spans`, without filler such as "please" or "also". */
function besides(own: string, spans: readonly Span[]): string {
  const parts: string[] = []
  let at = 0
  for (const { start, end } of [...spans].sort((a, b) => a.start - b.start)) {
    parts.push(own.slice(at, Math.max(at, start)))
    at = Math.max(at, end)
  }
  return [...parts, own.slice(at)]
    .flatMap((part) => part.split("\n"))
    .map((part) =>
      part
        .replace(/^[^\p{L}\p{N}]+/u, "")
        .replace(LEAD_IN, "")
        .trim()
    )
    .filter((part) => /[\p{L}\p{N}]/u.test(part))
    .join("\n")
}

/** Said beside a wish, and asking for nothing. */
const REMARK =
  /^(?:(?:good|nice|great) to know|just so you know|for the record|that['’]s (?:all|it)|that is all|great|perfect|cool|cheers|bye|good (?:morning|evening|night))[\s.!,]*$/iu

/** Whether nothing is left of the owner's words that wants an answer. */
const isDone = (rest: string): boolean =>
  rest === "" || rest.split("\n").every((line) => REMARK.test(line))

/** Whether kept words are more than one clause, of which one may be a request. */
const HAS_CLAUSES = /[,;–—]\s|\s(?:and|so|then|but)\s/iu

/** Something to do, said as "remember": the turn goes on with it. */
const TO_DO = /\b(?:have to|has to|need to|needs to|got to|must|should)\b/iu

/**
 * What an outright request comes to in a message that nobody saw being typed: nothing is saved,
 * and the owner hears why.
 */
export function askedUntyped(
  message: string,
  memoryText: RememberDeps["memoryText"]
): Captured | undefined {
  const typed = typedPart(withoutRuns(message))
  const { own, more } = typed
  const asked = sentencesOf(own).filter(({ start, end }) =>
    isKeepRequest(own.slice(start, end))
  )
  if (asked.length === 0) return undefined
  const toDo = TO_DO.test(own)
  const { asks, ...rest } = restOf(
    typed,
    withoutSecrets(own, memoryText).told,
    memoryText,
    !toDo
  )
  return {
    remembered: [],
    refused: "untyped",
    only: !more && isDone(besides(own, asked)) && !toDo && !asks,
    ...rest,
  }
}

/**
 * `Remember` for one turn. A message without a cue costs no model call. When the model is away or
 * its reply is unusable nothing is saved and the turn goes on; only an outright "remember that"
 * is then answered with `refused`, so the owner is never left to think that it was kept.
 */
export function createRemember(deps: RememberDeps): Remember {
  const { store, memoryText, signal } = deps
  return async (message, queue) => {
    const part = typedPart(message)
    const { own: typed, more: untyped, signed } = part
    if (signed) return askedUntyped(message, memoryText)
    if (!sentencesOf(typed).some((s) => isCue(typed.slice(s.start, s.end))))
      return undefined
    const {
      own,
      refused: secret,
      more: cut,
      told: toldSecrets,
    } = withoutSecrets(typed, memoryText)
    const more = untyped || cut
    const sentences = sentencesOf(own)
    const asked = sentences.filter((s) =>
      isKeepRequest(own.slice(s.start, s.end))
    )
    if (!sentences.some((s) => isCue(own.slice(s.start, s.end)))) {
      if (!secret) return undefined
      const { asks, ...rest } = restOf(part, toldSecrets, memoryText)
      return {
        remembered: [],
        refused: "secret",
        only: !more && isDone(besides(own, [])) && !asks,
        ...rest,
      }
    }

    let memories: Memory[] = []
    let picked: Picked | undefined
    try {
      const reply = await queue.run("foreground", (client) => {
        // Now, and not before the wait: one may have been deleted meanwhile.
        memories = listed(store.list(), own)
        return client.complete(rememberRequest(own, memories))
      })
      picked = parsePicked(reply.text)
    } catch {
      // The rest of the turn meets the same model and says what is wrong with it.
      picked = undefined
    }
    if (signal?.aborted === true) return undefined

    const remembered: AskRemembered[] = []
    const kept: Span[] = []
    /** Picked and not kept, which the owner is told. */
    const turnedDown: Span[] = []
    const changed = new Set<string>()
    let refused: MemoryRefusal | undefined = secret ? "secret" : undefined
    let known = false
    for (const item of picked?.items ?? []) {
      const span = findStatement(own, item.words)
      if (
        span === undefined ||
        kept.some(({ start, end }) => span.start < end && start < span.end)
      )
        continue
      const words = memoryText(
        own.slice(span.start, span.end).replace(/\s+/gu, " ")
      )
      if (!words.ok) {
        if (words.reason === "secret") {
          refused = "secret"
          turnedDown.push(span)
        }
        continue
      }
      const old =
        item.replaces === null ? undefined : memories[item.replaces - 1]
      const from = deps.turn === undefined ? {} : { turn: deps.turn }
      let saved: MemorySaved
      try {
        saved =
          (old !== undefined &&
          !changed.has(old.id) &&
          sharesWord(old.text, words.text)
            ? await store.change(old.id, words.text, {
                ...from,
                was: old.text,
              })
            : undefined) ??
          (await store.save(words.text, { origin: "chat", ...from }))
      } catch {
        // What was kept before it stands, and the owner has to hear of both.
        refused ??= "unusable"
        turnedDown.push(span)
        continue
      }
      if (!saved.ok) {
        refused ??= saved.reason
        turnedDown.push(span)
        continue
      }
      kept.push(span)
      if (saved.known === true) {
        // Not this turn's: to undo it would delete what was there before.
        known = true
        continue
      }
      const { id, text, suggestsRule } = saved.memory
      changed.add(id)
      remembered.push({
        id,
        text,
        ...(saved.before === undefined ? {} : { before: saved.before }),
        suggestsRule,
      })
    }
    // Asked for outright and not kept: the owner has to hear it.
    const missed = asked.filter(
      (sentence) =>
        !kept.some(
          ({ start, end }) => sentence.start < end && start < sentence.end
        )
    )
    if (missed.length > 0)
      refused ??= isSecret(message, memoryText) ? "secret" : "unusable"
    if (remembered.length === 0 && refused === undefined && !known)
      return undefined
    // Asked to keep something it did not: a to-do said as "remember", so the turn goes on with it.
    const later = missed.some(({ start, end }) =>
      TO_DO.test(own.slice(start, end))
    )
    const toDo =
      picked !== undefined && missed.length > 0 && (picked.asks || later)
    const { asks, ...rest } = restOf(part, toldSecrets, memoryText, !later)
    return {
      remembered,
      ...(refused === undefined ? {} : { refused }),
      // The code reads what is left: the model may overlook "add milk to my list".
      only:
        !more &&
        !toDo &&
        // "I have guests on Saturday, find me a restaurant" is a wish and a request in one.
        !(
          picked?.asks === true &&
          kept.some(({ start, end }) => HAS_CLAUSES.test(own.slice(start, end)))
        ) &&
        !asks &&
        isDone(besides(own, [...kept, ...turnedDown, ...missed])),
      ...rest,
    }
  }
}

import type { AskRemembered } from "@eido/schemas"
import { DEFAULT_CHARS_PER_TOKEN, estimateTokens } from "../inference/budget"
import type { InferenceRequest } from "../inference/types"
import { meaningfulWords } from "./told"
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

const isLetter = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char)

/**
 * The short quotations of `text`, with their marks, and the first mark of one that is no such: it
 * is long, holds another or never closes.
 */
function quotationsOf(text: string): { short: Span[]; other?: Span } {
  const marks = [...text.matchAll(QUOTE_MARK)]
    .map(({ index, 0: mark }) => ({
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
  const short: Span[] = []
  for (let at = 0; at < marks.length; at += 2) {
    const open = marks[at]
    const close = marks[at + 1]
    if (open === undefined) break
    const inside = text.slice(open.end, close?.start)
    // A straight mark says not which end it is, but the spaces around it do.
    if (
      close === undefined ||
      CLOSES[open.mark]?.includes(close.mark) !== true ||
      (open.mark === close.mark && inside !== inside.trim()) ||
      inside.includes("\n") ||
      isLetter(text[open.start - 1]) ||
      isLetter(text[close.end]) ||
      words(inside) > SHORT_QUOTE_WORDS
    )
      return { short, other: open }
    short.push({ start: open.start, end: close.end })
  }
  return { short }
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
  !isCue(line)

/** Where the first line stands that is empty, indented, quoted, or opens a letter. */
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
    start += line.length + 1
  }
  return text.length
}

interface Typed {
  /** One line for each line of the message. */
  own: string
  /** Whether the message says anything after them. */
  more: boolean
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
  if (end > MAX_OWN_WORDS) return { own: "", more: true }
  return {
    own: head
      .slice(0, end)
      .replace(/[^\S\n]+/gu, " ")
      .replace(/ ?\n ?/gu, "\n")
      .trim(),
    more: /[\p{L}\p{N}]/u.test(whole.slice(end)),
  }
}

/** The owner's own words of a message, and nothing that they may have pasted or quoted. */
export const ownWords = (message: string): string => typedPart(message).own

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
  for (const stop of text.matchAll(/[.!?]+(?=\s|$)|\n/gu)) {
    if (stop[0] === "." && ABBREVIATION.test(text.slice(0, stop.index)))
      continue
    close(stop.index + stop[0].length)
  }
  close(text.length)
  return spans
}

const POLITE = /\b(?:can|could|would|will) you\b/iu
const KEEP = new RegExp(
  `^${LEAD}${KEEP_VERB}(?:\\s+(?:that|this|the following)\\b(?!\\s+(?:e-?mail|mail|message|text|invoice|file|document|meeting|call|time|day|one|person|guy|place)\\b)|\\s*[:,–—-]|(?=\\s+(?:i|i['’]m|i['’]ve|i['’]d|my|we|our|not|never|always|no)\\b))`,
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

const ADVERBS =
  "(?:(?:really|also|usually|generally|normally|much|often|mostly|just|do|always|never)\\s+)*"
const STYLE =
  "(?:short(?:er)?|brief(?:er)?|concise|long(?:er)?|(?:in)?formal|casual|warm(?:er)?|polite|plain(?:er)?|simple|simpler|friendl(?:y|ier)|direct)"
const WRITINGS =
  "(?:answers?|replies|e-?mails?|mails?|drafts?|messages?|summar(?:y|ies)|texts?|sentences|words)"

/** How people say what they like. Each is a cue to ask the model, and saves nothing by itself. */
const CUES: readonly RegExp[] = [
  String.raw`\b(?:from now on|from here on|going forward|by default|as a rule|whenever|every time|each time)\b`,
  String.raw`^in (?:the )?future\b`,
  String.raw`^${LEAD}(?:always|never)\b`,
  String.raw`\b(?:i|we|you|should|must)\s+(?:always|never)\s+(?!(?:got|get|received|heard|saw|seen|answered|replied|sent|paid|found|finished|did|had|been|knew)\b)`,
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

const hasCue = (text: string): boolean => CUES.some((cue) => cue.test(text))

const isCue = (sentence: string): boolean =>
  !isQuestion(sentence) && (KEEP.test(sentence) || hasCue(sentence))

/** Whether the owner's own words ask outright for something to be kept ("remember that …"). */
export const asksToRemember = (message: string): boolean => {
  const own = ownWords(message)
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
  `^${LEAD}(?:${KEEP_VERB}(?:\\s+(?:that|this|the following)\\b)?[\\s,:–—-]*)?${LEAD}`,
  "iu"
)
/** A condition before a statement belongs to it: "when it is work, …". */
const CONDITION =
  /^(?:if|when|whenever|unless|until|while|for|in|on|at|with|before|after|during|except|apart|from now on)\b/iu
const REPORTED =
  /\b(?:says?|said|wrote|writes|told|tells|asked|asks|claims?|claimed|mentioned|thinks|thought|according to|suppose|assume|pretend|imagine)\b/iu
const OWNER_REPORTS =
  /\bi\s+(?:have\s+|already\s+|just\s+)*(?:said|told|asked)\b/iu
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
    else if (!hasCue(before)) start = opens
  }
  start = lead(start, last.end)

  let end = said
  const after = own.slice(said, last.end)
  // "…, she wrote" says whose words they are.
  if (/^\s*[,;–—-]/u.test(after) && REPORTED.test(after)) return undefined
  if (QUALIFIES.test(after)) end = last.end
  else if (
    !/^(?:\s*$|\s*[,;.!?)–—]|\s+(?:and|so|because|please|thanks|thank you)\b)/iu.test(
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

/** `own` without the sentences that hold a secret, so that none is ever put in a prompt. */
function withoutSecrets(
  own: string,
  memoryText: RememberDeps["memoryText"]
): { own: string; refused: boolean } {
  const holds = (text: string): boolean => isSecret(text, memoryText)
  const sentences = sentencesOf(own).map(({ start, end }) =>
    own.slice(start, end).trim()
  )
  // A secret may be split over sentences: "my PIN: remember it. 4821".
  const open = sentences.filter((sentence) => !holds(sentence))
  const left = open.join("\n")
  const clean = left !== "" && holds(left) ? "" : left
  if (open.length === sentences.length && clean !== "")
    return { own, refused: false }
  return {
    own: clean,
    refused: sentences.some(
      (sentence) => isKeepRequest(sentence) && (clean === "" || holds(sentence))
    ),
  }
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
    .map((part) => part.trim().replace(LEAD_IN, ""))
    .filter((part) => words(part) > 0)
    .join("\n")
}

/** Something to do, said as "remember": the turn goes on with it. */
const TO_DO = /\b(?:have to|has to|need to|needs to|got to|must|should)\b/iu

/**
 * What an outright request comes to in a message that nobody saw being typed: nothing is saved,
 * and the owner hears why.
 */
export function askedUntyped(message: string): Captured | undefined {
  const { own, more } = typedPart(message)
  const asked = sentencesOf(own).filter(({ start, end }) =>
    isKeepRequest(own.slice(start, end))
  )
  if (asked.length === 0) return undefined
  return {
    remembered: [],
    refused: "untyped",
    only: !more && besides(own, asked) === "" && !TO_DO.test(own),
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
    const { own: typed, more } = typedPart(message)
    if (!sentencesOf(typed).some((s) => isCue(typed.slice(s.start, s.end))))
      return undefined
    const { own, refused: secret } = withoutSecrets(typed, memoryText)
    const sentences = sentencesOf(own)
    const asked = sentences.filter((s) =>
      isKeepRequest(own.slice(s.start, s.end))
    )
    if (!sentences.some((s) => isCue(own.slice(s.start, s.end))))
      return secret
        ? {
            remembered: [],
            refused: "secret",
            only: !more && besides(own, []) === "",
          }
        : undefined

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
        if (words.reason === "secret") refused = "secret"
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
            ? await store.change(old.id, words.text, from)
            : undefined) ??
          (await store.save(words.text, { origin: "chat", ...from }))
      } catch {
        // What was kept before it stands, and the owner has to hear of both.
        refused ??= "unusable"
        continue
      }
      if (!saved.ok) {
        refused ??= saved.reason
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
    const rest = besides(own, [...kept, ...missed])
    const restAsks = sentencesOf(rest).some((s) =>
      isQuestion(rest.slice(s.start, s.end))
    )
    // Asked to keep something it did not: a to-do said as "remember", so the turn goes on with it.
    const asksMore = picked?.asks ?? true
    return {
      remembered,
      ...(refused === undefined ? {} : { refused }),
      only:
        !more &&
        (rest === ""
          ? picked === undefined || missed.length === 0 || !asksMore
          : !restAsks && !asksMore),
    }
  }
}

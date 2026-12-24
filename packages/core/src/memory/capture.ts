import type { AskRemembered } from "@eido/schemas"
import { DEFAULT_CHARS_PER_TOKEN, estimateTokens } from "../inference/budget"
import type { InferenceRequest } from "../inference/types"
import { meaningfulWords } from "./told"
import type { Memory, MemoryRefusal, MemoryStore, Remember } from "./types"

// Saves what the owner says in the chat about how they like things (ADR 0026). The local model
// only points at a piece of the message. Code decides which part of it the owner typed, checks
// that the piece is there word for word and is a whole statement, and stores the owner's own
// words, never the model's. Nothing else is shown to the model: no earlier turn, no search result
// and nothing a connector delivered, so none of it can become a memory.

/** A message longer than this may hold something pasted, so only its first paragraph counts. */
const LONG_MESSAGE = 600
/** One paragraph longer than this is more likely pasted than typed. */
const MAX_OWN_WORDS = 1200
/** A quotation of more words than this is somebody else's text; a shorter one may be a wording. */
const SHORT_QUOTE_WORDS = 4
const MAX_ITEMS = 3
const REPLY_TOKENS = 400
/** Room for the memories a new one may replace, in estimated tokens. */
const LISTED_TOKENS = 1200

// ---- What the owner typed themselves ----

/** The header line of a mail, or what a mail program writes above one that it quotes. */
const MAIL_LINE =
  /^[ \t>*]*(?:(?:from|to|cc|bcc|subject|date|sent|reply-to)\**[ \t]*:|on\b.{0,200}\bwrote:|[-_ ]*(?:begin )?forwarded message|[-_ ]*original message)/imu
/** The same inside a line: a paste into a one-line box loses its line breaks. */
const MAIL_INLINE =
  /\b(?:From|To|Cc|Subject|Sent|Date|Reply-To):\s|-{2,}\s*(?:Forwarded|Original) [Mm]essage|\bBegin forwarded message\b/u
/** A line that greets somebody else by name opens a letter. */
const LETTER_START =
  /^[ \t]*(?:[Dd]ear|[Hh]i|[Hh]ello|[Hh]ey|[Gg]ood (?:morning|afternoon|evening))[ \t]+(?!(?:[Ee]ido|there|again)\b)(?:[\p{L}'’.-]+(?:[ \t]+[\p{L}'’.-]+){0,3}[ \t]*[,!:]|\p{Lu}[\p{L}'’.-]+(?:[ \t]+\p{Lu}[\p{L}'’.-]+){0,2})[ \t]*$/mu
/** "This mail: …", "Cleo wrote: …": what follows is not the owner's. */
const INTRODUCES_PASTE =
  /\b(?:this|these|following|below|e-?mail|mail|message|text|letter|note|thread|page|article|says|said|saying|wrote|writes|written|reads|asks|asked|replied|answered|summari[sz]e|translate)[ \t]*:/giu
const LINE_ENDS_IN_COLON = /:[ \t]*(?:\n|$)/gu
const KEEP_VERB =
  "(?:remember|keep in mind|bear in mind|don['’]t forget|do not forget|make a note|note|memori[sz]e)"
/** The owner asks for what follows to be kept, so the colon introduces their own words. */
const KEEPS_WHAT_FOLLOWS = new RegExp(
  `\\b${KEEP_VERB}(?:[ \\t]+(?:this|these|the following))?[ \\t]*:$`,
  "iu"
)

/** Where text that is not the owner's begins, or the length of the message. */
function pasteStart(message: string): number {
  const starts = [MAIL_LINE, MAIL_INLINE].map((mark) => message.search(mark))
  const letter = LETTER_START.exec(message)
  if (letter !== null) starts.push(letter.index)
  for (const mark of [INTRODUCES_PASTE, LINE_ENDS_IN_COLON])
    for (const found of message.matchAll(mark)) {
      const colon = found.index + found[0].indexOf(":") + 1
      if (
        !KEEPS_WHAT_FOLLOWS.test(message.slice(Math.max(0, colon - 60), colon))
      )
        starts.push(colon)
    }
  return Math.min(message.length, ...starts.filter((at) => at >= 0))
}

const words = (text: string): number => text.match(/\p{L}+/gu)?.length ?? 0

/** `text` without its long quotations. One that never closes runs to the end. */
const withoutQuotes = (text: string): string =>
  text.replace(
    /"[^"]*(?:"|$)|“[^”]*(?:”|$)|«[^»]*(?:»|$)|„[^“”]*(?:[“”]|$)/gu,
    (quote) => (words(quote) > SHORT_QUOTE_WORDS ? "\n" : quote)
  )

const withoutMaterial = (message: string): string =>
  withoutQuotes(
    message
      .slice(0, pasteStart(message))
      .replace(/(```|~~~)[\s\S]*?(?:\1|$)/gu, "\n")
      .replace(/`[^`\n]*`/gu, "\n")
      // A quoted line, and the lines under it that a mail program wrapped.
      .replace(/^[ \t]*[>|][^\n]*(?:\n(?![ \t]*\n)[^\n]+)*/gmu, "\n")
      .replace(/^(?: {4}|\t)[^\n]*/gmu, "\n")
  )

/**
 * What the owner typed themselves, as lines of plain text. Quoted lines, code, long quotations and
 * everything from a mail header or a letter's greeting on are left out. A message that holds such
 * marks, or is long, counts only up to its first blank line. In doubt it keeps less.
 */
export function ownWords(message: string): string {
  const whole = message.normalize("NFC").replace(/\r\n?/gu, "\n").trim()
  const marked = withoutMaterial(whole) !== whole
  const [first = ""] = whole.split(/\n[ \t]*\n/u, 1)
  const text = (
    marked || whole.length > LONG_MESSAGE ? withoutMaterial(first) : whole
  )
    .replace(/[^\S\n]+/gu, " ")
    .replace(/ ?\n[ \n]*/gu, "\n")
    .trim()
  return text.length > MAX_OWN_WORDS ? "" : text
}

// ---- Whether a message is worth a model call ----

interface Span {
  start: number
  end: number
}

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

/** Words before a statement that are not part of it. */
const LEAD = `(?:(?:hey|hi|hello|ok|okay|please|eido|also|and|so|but|oh|btw|by the way|fyi|just|thanks|thank you|can you|could you|would you|will you|i want you to|i need you to|i['’]d like you to|you should)\\b[\\s,:.!–—-]*|(?:no|nope|yes|actually|well|right)[ ]*[,.!:–—-]+\\s*|(?:actually)\\s+)*`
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

const isCue = (sentence: string): boolean =>
  !isQuestion(sentence) &&
  (KEEP.test(sentence) || CUES.some((cue) => cue.test(sentence)))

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

/** Whether a quotation is open at the end of `before`. */
const insideQuote = (before: string): boolean =>
  (before.match(/"/gu)?.length ?? 0) % 2 === 1 ||
  before.lastIndexOf("“") > before.lastIndexOf("”") ||
  before.lastIndexOf("«") > before.lastIndexOf("»")

const isLetter = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char)

/** The statement at `at` in the owner's words, or undefined when the piece is not a whole one. */
function statementAt(own: string, at: Span): Span | undefined {
  if (isLetter(own[at.start - 1]) || isLetter(own[at.end])) return undefined
  const sentences = sentencesOf(own)
  const first = sentences.find(({ end }) => at.start < end)
  const last = sentences.find(({ end }) => at.end <= end)
  if (first === undefined || last === undefined) return undefined
  if (isQuestion(own.slice(first.start, first.end))) return undefined

  const lead = (from: number, to: number): number =>
    from + (LEAD_IN.exec(own.slice(from, to))?.[0].length ?? 0)
  const opens = Math.min(lead(first.start, first.end), first.end)
  const before = own.slice(opens, at.start)
  if (insideQuote(own.slice(first.start, at.start))) return undefined
  if (REPORTED.test(before) && !OWNER_REPORTS.test(before)) return undefined
  let start = at.start
  if (before.trim() !== "") {
    if (CONDITION.test(before)) start = opens
    // Cut in the middle, "I never approve this" could be kept as "approve this".
    else if (!/(?:[,;:(–—]|\s(?:and|but|so|because|also))\s*$/iu.test(before))
      return undefined
  }
  start = lead(start, last.end)

  let end = at.end
  const after = own.slice(at.end, last.end)
  if (QUALIFIES.test(after)) end = last.end
  else if (
    !/^(?:\s*$|\s*[,;:.!?)–—"”]|\s+(?:and|so|because|please|thanks|thank you)\b)/iu.test(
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
    .replace(/^[\s"]+|[\s".,;:!]+$/gu, "")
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
  /** `memoryText` of `memory/text.ts`: the words as a memory, or why they cannot be one. */
  memoryText: (
    raw: string
  ) => { ok: true; text: string } | { ok: false; reason: "secret" | "unusable" }
  /** The turn's stop signal: a stopped turn saves nothing. */
  signal?: AbortSignal
}

/** Shorter than any limit on a memory's length. */
const PIECE = 200

/** `own` without the sentences that hold a secret, so that none is ever put in a prompt. */
function withoutSecrets(
  own: string,
  memoryText: RememberDeps["memoryText"]
): { own: string; refused: boolean } {
  // Words too long for a memory are refused for that first, so a long text is looked at in pieces
  // that overlap.
  const isSecret = (text: string): boolean => {
    for (let at = 0; at === 0 || at < text.length; at += PIECE / 2) {
      const checked = memoryText(text.slice(at, at + PIECE))
      if (!checked.ok && checked.reason === "secret") return true
    }
    return false
  }
  const sentences = sentencesOf(own).map(({ start, end }) =>
    own.slice(start, end).trim()
  )
  // A secret may be split over sentences: "my PIN: remember it. 4821".
  const open = sentences.filter((sentence) => !isSecret(sentence))
  const left = open.join("\n")
  const clean = left !== "" && isSecret(left) ? "" : left
  if (open.length === sentences.length && clean !== "")
    return { own, refused: false }
  return {
    own: clean,
    refused: sentences.some(
      (sentence) =>
        isKeepRequest(sentence) && (clean === "" || isSecret(sentence))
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

/**
 * `Remember` for one turn. A message without a cue costs no model call. When the model is away or
 * its reply is unusable nothing is saved and the turn goes on; only an outright "remember that"
 * is then answered with `refused`, so the owner is never left to think that it was kept.
 */
export function createRemember(deps: RememberDeps): Remember {
  const { store, memoryText, signal } = deps
  return async (message, queue) => {
    const typed = ownWords(message)
    if (!sentencesOf(typed).some((s) => isCue(typed.slice(s.start, s.end))))
      return undefined
    const { own, refused: secret } = withoutSecrets(typed, memoryText)
    const sentences = sentencesOf(own)
    const asked = sentences.filter((s) =>
      isKeepRequest(own.slice(s.start, s.end))
    )
    // Something was pasted, quoted or held back, so there is more to the message than this.
    const cutShort =
      typed.replace(/\s+/gu, " ") !==
      message.normalize("NFC").replace(/\s+/gu, " ").trim()

    if (!sentences.some((s) => isCue(own.slice(s.start, s.end))))
      return secret
        ? {
            remembered: [],
            refused: "secret",
            only: !cutShort && besides(own, []) === "",
          }
        : undefined

    const memories = listed(store.list(), own)
    let picked: Picked | undefined
    try {
      const reply = await queue.run("foreground", (client) =>
        client.complete(rememberRequest(own, memories))
      )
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
      const saved =
        (old !== undefined &&
        !changed.has(old.id) &&
        sharesWord(old.text, words.text)
          ? await store.change(old.id, words.text, from)
          : undefined) ??
        (await store.save(words.text, { origin: "chat", ...from }))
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
    if (missed.length > 0) refused ??= "unusable"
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
        !cutShort &&
        (rest === ""
          ? picked === undefined || missed.length === 0 || !asksMore
          : !restAsks && !asksMore),
    }
  }
}

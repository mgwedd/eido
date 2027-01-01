import type { Span } from "./mask-text"

// How the finder reads a conversation (ADR 0023): line by line, each without the name in front of
// it, so that "Mom: sunflower" is an answer like any other. Every pattern here runs on text anyone
// can send, so none may backtrack without a bound.

/** What core puts in front of a text of the owner's, and of someone it cannot name. */
const LABELS = ["owner", "someone"]
const LABEL =
  /(?<=^|\n)([\p{L}\p{N}_+(\p{Extended_Pictographic}][^\n:]{0,199}):[ \t]{1,5}(?=\S)/gu

export type Line = Span & {
  text: string
  /** Who said it, in lower case. Undefined where the text is no conversation. */
  by?: string
}

export type Conversation = {
  /** The text without the names in front of its lines. */
  text: string
  lines: Line[]
  /** The stretches of the text as given that became this one. */
  back: (span: Span) => Span[]
  /** Names, in the text as given, that may as well be the value the line before them is about. */
  doubtful: Span[]
}

type Label = Span & {
  by: string
  /** Where the name itself stands, when it may be what the line before it was going to say. */
  doubtful?: Span
}

/** What a stranger to eido may be called: a number, an address, or anything without a digit. */
const CALLED = /^(?:\+?[\d\s().-]{7,}|[^\s@]+@\S+|\P{Nd}+)$/u
const CAPITAL = /^[^\p{Ll}]/u
/** The end of a line that goes on in the next one: "the code is". */
const GOES_ON = /(?:\b(?:is|are|was)|[:=])\s*$/iu
const LINE_BEFORE = 200

/**
 * The names in front of lines. A text is a conversation when it starts with one, and one of them is
 * known, comes again, or stands on every line. `means` tells a label that says what the line holds.
 */
function labelsIn(
  text: string,
  names: readonly string[],
  means: RegExp
): Label[] {
  const known = new Set([
    ...LABELS,
    ...names.map((name) => name.trim().toLowerCase()),
  ])
  const isKnown = (by: string) =>
    known.has(by) || known.has(by.replace(/ \([^()]*\)$/u, ""))
  const count = new Map<string, number>()
  const labels = [...text.matchAll(LABEL)].flatMap(
    ({ 0: match, 1: name = "", index }) => {
      const by = name.trim().toLowerCase()
      if (!isKnown(by) && (means.test(name) || !CALLED.test(name))) return []
      count.set(by, (count.get(by) ?? 0) + 1)
      const start = index
      return [{ start, end: start + match.length, by, name }]
    }
  )
  const [first] = labels
  if (first === undefined || text.slice(0, first.start).trim() !== "") return []
  const everywhere =
    labels.length > 1 &&
    labels.length ===
      text.split("\n").filter((line) => line.trim() !== "").length
  if (
    !everywhere &&
    count.size === labels.length &&
    !labels.some(({ by }) => isKnown(by))
  )
    return []
  return labels.flatMap(({ name, ...label }): Label[] => {
    const { by, start } = label
    if (isKnown(by) || (count.get(by) ?? 0) > 1) return [label]
    if (!everywhere && !CAPITAL.test(name)) return []
    const before =
      text
        .slice(Math.max(0, start - LINE_BEFORE), start)
        .trimEnd()
        .split("\n")
        .at(-1) ?? ""
    return GOES_ON.test(before) && means.test(before)
      ? [{ ...label, doubtful: { start, end: start + name.length } }]
      : [label]
  })
}

export function readConversation(
  raw: string,
  names: readonly string[],
  means: RegExp
): Conversation {
  const labels = labelsIn(raw, names, means)
  let text = ""
  /** The parts that are kept: where each starts here, and in the text as given. */
  const kept: { at: number; from: number }[] = []
  let read = 0
  for (const { start, end } of [
    ...labels,
    { start: raw.length, end: raw.length },
  ]) {
    kept.push({ at: text.length, from: read })
    text += raw.slice(read, start)
    read = end
  }
  const lines: Line[] = []
  let next = 0
  let by: string | undefined
  for (const { 0: line, index } of text.matchAll(/[^\n]+/gu)) {
    // One text can have several lines, and only the first has the name.
    for (; next < labels.length && (kept[next + 1]?.at ?? 0) <= index; next++)
      by = labels[next]?.by
    lines.push({
      start: index,
      end: index + line.length,
      text: line,
      ...(by === undefined ? {} : { by }),
    })
  }
  return {
    text,
    lines,
    doubtful: labels.flatMap(({ doubtful }) => doubtful ?? []),
    back({ start, end }) {
      // The part it starts in: the last one that starts no later.
      let low = 0
      let high = kept.length - 1
      while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if ((kept[middle]?.at ?? 0) <= start) low = middle
        else high = middle - 1
      }
      const found: Span[] = []
      for (let i = low; i < kept.length; i++) {
        const part = kept[i]
        if (part === undefined || part.at >= end) break
        const stop = Math.min(end, kept[i + 1]?.at ?? text.length)
        const from = Math.max(start, part.at)
        if (stop > from)
          found.push({
            start: part.from + from - part.at,
            end: part.from + stop - part.at,
          })
      }
      return found
    },
  }
}

/** How many lines after a question may answer it. */
const ANSWER_LINES = 4
/** What an answer may start with before the answer itself. */
const LEAD =
  /^(?:(?:oh|hi|hey|yes|yeah|yep|sure|ok|okay|hm{1,5}|um{1,5}|well|so|ja|oui|s[ií]|sim|tak|да)[,.! ]{1,3}){0,3}(?:(?:(?:i )?think )?(?:it['\u2019]?s|it is|it was|that['\u2019]?s)|(?:i )?think|try|use|should be|maybe|probably|still|just|c['\u2019]est|es ist|het is|det (?:är|er)|ist|es|è|é|это|to)\s{1,3}/iu
const ordinary = (words: string) => new RegExp(`^(?:${words})$`, "iu")
/** Answers of one word that are no password. */
const PLAIN_ANSWER = ordinary(
  "y+e+s+|yea+h*|yep|yup|nah?|no+|nope|ok+|okay|okey|kk|sure|thx|thanks|thank|please|sorry|lol|haha\\p{L}{0,8}|hm+|um+|idk|dunno|wait|waiting|later|soon|now|never|nevermind|nvm|maybe|perhaps|probably|what|why|which|where|when|who|how|huh|hello|hi|hey|bye|done|sent|sending|texted|called|calling|check|checking|looking|forgot|forgotten|none|nothing|same|unchanged|tomorrow|today|tonight|yesterday|cool|great|good|perfect|nice|awesome|fine|right|correct|exactly|wrong|found|got|love|again|here|there|home|nein|doch|danke|bitte|gleich|moment|warte|oui|non|merci|attends|gracias|claro|espera|vale|luego|sim|n[aã]o|obrigad[ao]|s[iì]|grazie|aspetta|nee|bedankt|nej|tack|tak|nie|dzi[eę]ki|evet|hay[iı]r|да|нет|спасибо|сейчас|так|ні|дякую"
)
/** Words of a sentence: an answer that has one is a sentence, not a password in several words. */
const SENTENCE_WORD = ordinary(
  "i|i['\u2019]?(?:m|ll|ve|d)|you|u|he|she|we|they|it|it['\u2019]?s|me|him|her|us|them|my|your|our|his|their|the|a|an|this|that|these|those|is|are|was|were|be|been|am|do|does|did|don['\u2019]?t|didn['\u2019]?t|can|can['\u2019]?t|cannot|could|will|won['\u2019]?t|would|should|have|has|had|haven['\u2019]?t|not|no|yes|and|or|but|so|if|as|at|in|on|to|of|for|from|with|by|up|out|let|lets|let['\u2019]?s|ask|know|think|see|get|got|give|send|sent|text|call|check|look|looking|sec|second|minute|min|moment|one|sure|ok|okay|thanks|thank|please|sorry|idea|what|why|which|where|when|who|how|before|after|later|soon|now|then|still|just|again|same|home|here|there|today|tomorrow|tonight|good|love|ich|du|er|sie|wir|es|das|der|die|ist|nicht|weiß|je|tu|il|nous|le|la|les|ne|pas|sais|est|yo|t[uú]|el|los|no|s[eé]|est[aá]|under|behind|written|knows|has|set|un|una|que|eu|n[aã]o|sei|o|non|lo|so|ik|het|niet|weet|jag|det|vet|inte|jeg|ikke|nie|wiem|я|не|ты|он|это|знаю|ти"
)
const MADE_UP_WORD =
  /(?=\S{0,60}\p{L})(?=\S{0,60}(?:\d|\p{Ll}\p{Lu}|[!@#$%^&*_+=]\S))\S{5,60}/gu
const TIME = /^\d{1,2}(?::\d{2})?[ap]\.?m\b/iu

/** What an answer may end with after the password. */
const HEDGE =
  /[ \t]{1,3}(?:i (?:think|guess|believe)|probably|maybe|right|or so|lol|btw|thanks?|(?:all )?(?:lower ?case|one word)|no (?:caps|spaces?))$/iu
/** "it's x": what follows is what was asked for, unless it starts like a sentence. */
const IT_IS =
  /(?:it['\u2019]?s|it is|it was|that['\u2019]?s|est|ist|es|è|é|is|är|er)\s+$/iu

/** What of one line reads as the password someone was asked for. */
function answerIn({ start, text }: Line): Span[] {
  const lead = LEAD.exec(text)?.[0] ?? ""
  const said =
    /^(?:[^\n.,;:!?\u2026]|[.,;:!?](?!\s|$)){3,80}/u
      .exec(text.slice(lead.length))?.[0]
      .trimEnd()
      .replace(HEDGE, "") ?? ""
  const words = said.split(/\s+/u)
  const plain = (word = "") =>
    PLAIN_ANSWER.test(word) || SENTENCE_WORD.test(word)
  if (
    said.length >= 3 &&
    (words.length === 1 || IT_IS.test(lead)
      ? !plain(words[0])
      : words.length <= 6 &&
        !text.trimEnd().endsWith("?") &&
        !words.some((word) => SENTENCE_WORD.test(word)))
  )
    return [
      { start: start + lead.length, end: start + lead.length + said.length },
    ]
  return [...text.matchAll(MADE_UP_WORD)].flatMap(({ 0: word, index }) =>
    /^https?:/iu.test(word) || TIME.test(word)
      ? []
      : [
          {
            start: start + index,
            end: start + index + word.replace(/[.,;:!?)]+$/u, "").length,
          },
        ]
  )
}

/** A line that says what the one before it was: "that's the gate code". */
const POINTS_BACK =
  /^\s{0,8}(?:\^|(?:that|this|it|which)(?:['\u2019]?s| is| was)|(?:das|dies|es) (?:ist|war)|c['\u2019]est|(?:eso|esa|esta|este) es)(?=\s)/iu
/** One that says that its own next line gives it: "here's the wifi password". */
const GIVES_NEXT =
  /^\s{0,8}(?:(?:ok|okay|so|hi|hey|yes|sure|and|also)[,.! ]{1,3}){0,2}(?:here(?:['\u2019]?s| is| are)?|this is|(?:it|that)(?:['\u2019]?s| is)|sending|hier|voici|aqu[ií]|ecco)(?=\s)/iu
/** One that says something of a password, and waits for none: "I forgot the password". */
const NOT_WAITING =
  /\b(?:forgot\p{L}{0,3}|chang\p{L}{1,3}|reset|lost|wrong|hate|updated)\b/iu
/** The most words of a line that only names one: a longer line is a sentence of its own. */
const MOST_WORDS = 9
const MOST_CHARS = 200
/** The most lines after an answer that may be more of it: "sun", "flower". */
const MORE_LINES = 3

/** What a line says of passwords and codes. */
export type SaysOf = {
  /** Names a password, and not only a code. */
  password: (line: string) => boolean
  /** Names a password or a code. */
  either: (line: string) => boolean
  /** Names one at its end, with nothing after it. */
  atEnd: (line: string) => boolean
  /** Asks for one. */
  asks: (line: string) => boolean
  /** The numbers of a line, and its words with a digit. */
  figures: (line: Line) => Span[]
}

const isShort = (line: string): boolean =>
  line.length <= MOST_CHARS && line.trim().split(/\s+/u).length <= MOST_WORDS

/** A line of one word that could be a password, or a part of one. */
const isWord = (line: string): boolean => {
  const word = line.trim()
  if (!/^[^\s?]{2,80}$/u.test(word)) return false
  const plain = word.replace(/[.,;:!\u2026]+$/u, "")
  return !PLAIN_ANSWER.test(plain) && !SENTENCE_WORD.test(plain)
}

/**
 * The passwords and codes that another line tells of: "What's the wifi password?", "sunflower", or
 * "4829", "that's the gate code". In a conversation only someone else answers a question, and who
 * says "here's the password" gives it themselves. In any other text an answer has to stand alone on
 * the next line and be no name.
 */
export function answered(lines: readonly Line[], says: SaysOf): Span[] {
  const said = lines.filter(({ text }) => text.trim() !== "")
  const found: Span[] = []
  const valuesIn = (line: Line, password: boolean): Span[] =>
    password ? answerIn(line) : says.figures(line)
  /** What the last line that named one waits for: from whom, and for how many more lines. */
  let waits:
    | {
        password: boolean
        by: string | undefined
        from: "them" | "others" | "anyone"
        left: number
      }
    | undefined
  /** Who gave the last answer, and how many more lines of theirs may go on with it. */
  let going: { by: string; left: number } | undefined
  said.forEach((line, i) => {
    const { text, by } = line
    if (says.asks(text)) {
      waits = {
        password: says.password(text),
        by,
        from: "others",
        left: ANSWER_LINES,
      }
      going = undefined
      return
    }
    if (by === undefined) {
      if (waits?.password === true && /^\s{0,8}\p{Ll}\S{2,79}\s*$/u.test(text))
        found.push(...answerIn(line))
      waits = undefined
      return
    }
    if (isShort(text) && says.either(text)) {
      const password = says.password(text)
      const before = said[i - 1]
      const alone = says.atEnd(text) && !NOT_WAITING.test(text)
      if (before?.by === by && (POINTS_BACK.test(text) || alone)) {
        const given = valuesIn(before, password).concat(says.figures(before))
        if (given.length > 0) {
          found.push(...given)
          waits = undefined
          return
        }
      }
      if (alone) {
        waits = {
          password,
          by,
          from: GIVES_NEXT.test(text) ? "them" : "anyone",
          left: 2,
        }
        going = undefined
        return
      }
    }
    if (going !== undefined) {
      if (going.by === by && going.left > 0 && isWord(text)) {
        going.left--
        found.push({ start: line.start, end: line.end })
        return
      }
      going = undefined
    }
    if (waits === undefined) return
    waits.left--
    if (
      waits.from === "anyone" ||
      (waits.by === by) === (waits.from === "them")
    ) {
      const given = valuesIn(line, waits.password)
      if (given.length > 0) {
        found.push(...given)
        if (waits.password && isWord(text)) going = { by, left: MORE_LINES }
        waits = undefined
      }
    }
    if (waits?.left === 0) waits = undefined
  })
  return found
}

import { foldText, latinLetters, sentences } from "./mask-text"
import type { Span } from "./mask-text"
import { isFirstName, isOrdinary, isOrdinaryAbroad, isToDo } from "./mask-words"

// Passwords and codes that no "is" or ":" points at (ADR 0023): the answer to a question, the end of
// a short note, the other part of an item, and what is said in other languages. Where only the shape
// says so, ordinary words are left alone. The same rule as in mask-secrets.ts holds for every
// pattern: anyone can send the text, so each gap is bounded.

/** A password with the words that say it is one. */
export type Told = Span & { said: string; value: string }

/** The words for a password in German, Dutch, French, Spanish, Portuguese, Italian and Russian. */
const ABROAD =
  "passw[\\u00F6o]rt(?:er)?|kennwort|wachtwoord(?:en)?|mots? de passe|contrase[\\u00F1n]as?|palavras?-passe|parola d['\\u2019]ordine|(?<!\\p{L})senhas?|\\u043F\\u0430\\u0440\\u043E\\u043B[\\u044C\\u0438]"
/** And in Chinese and Japanese, where no space stands around them. */
const NO_SPACES =
  "\\u5BC6\\u7801|\\u5BC6\\u78BC|\\u53E3\\u4EE4|\\u30D1\\u30B9\\u30EF\\u30FC\\u30C9|\\u6697\\u8A3C\\u756A\\u53F7"
export const ABROAD_WORD = new RegExp(`${ABROAD}|${NO_SPACES}`, "iu")
/** What a password is called: the answer can be plain words. */
const WORD = `(?:pass ?(?:word|code|phrase)s?|passwd|(?<!\\p{L})pwd?|${ABROAD}|${NO_SPACES})(?!\\p{L})`
const OPENER = "key ?pad|buzzer|lock ?box|pad ?lock|intercom"
/** What opens a door or a lock: the answer is a number. */
const LOCK = `${OPENER}|alarm|safe|gate|garage(?: door)?|entry|(?:front |back |side |main )?door`
const CODE = "(?<!\\p{L})(?:pin|codes?|combination|combo)(?!\\p{L})"
/** What alone says that a number beside it opens it. */
const LABELS_CODE = `(?:${CODE}|(?<!\\p{L})(?:${OPENER}|(?:front |back |side |main |garage )door)(?!\\p{L}))`
/** Every word that says that a text speaks of a password or a code, in any of the languages. */
export const NAMES_SECRET = `${ABROAD_WORD.source}|${CODE}|(?<!\\p{L})(?:${OPENER})(?!\\p{L})`
const HAS_WORD = new RegExp(WORD, "iu")
const HAS_CODE = new RegExp(CODE, "iu")

const OTHER_CODES =
  /\b(?:zip|area|post(?:al)?|country|dress|source|error) codes?\b|\bcode (?:review|freeze|change|base)s?\b/giu
/** "Password manager": what is asked about is no password. */
const NOT_THE_PASSWORD =
  /pass ?(?:word|code|phrase)s? (?:reset|policy|manager|rules|help|changes?|requirements)\b/giu

/**
 * What an answer stands under: the question, without the codes in it that are no secret. "What is
 * the wifi password?" over a bare word says that the word is one.
 */
export const askedFor = (question: string): string =>
  question.replace(OTHER_CODES, " ")

/** What is asked for: a password, which plain words can be, or only a code. */
type Asked = { plain: boolean }

const WHAT_IS = /\bwhat(?:['\u2019]?s| is| was| are| were)\b/iu
const ASKS =
  /\b(?:remind me|remember|got|anyone|(?:can|could|would|will|do|does|did) (?:you|u|we|i|he|she|they|someone)\b[^?]{0,60}\b(?:know|have|remember|tell|send|share|give|get|find|text))\b/iu
/** A question about one, not for it. */
const ABOUT_ONE =
  /\b(?:when|why|where|who|how|if|forg[eo]t(?:ten)?|lost|chang\p{L}{1,3}|reset|updat\p{L}{1,3}|expir\p{L}{1,3}|safe to|need|wrong|happen(?:s|ed)?|work(?:s|ing)?)\b/iu

/** What a sentence asks for, when it asks for a password or a code. */
function asksFor(sentence: string): Asked | undefined {
  const question = askedFor(sentence.slice(-300))
    .replace(NOT_THE_PASSWORD, " ")
    .trim()
  if (!/\?["')\]*_]{0,3}$/u.test(question) && !/^\W{0,5}what/iu.test(question))
    return undefined
  const plain = HAS_WORD.test(question)
  if (!plain && !HAS_CODE.test(question)) return undefined
  // "Which password?" asks about the question before it.
  if (
    /\b(?:wrong|happen(?:s|ed)?|if)\b|^\W*(?:what|which) \p{L}+\W*$/iu.test(
      question
    )
  )
    return undefined
  if (WHAT_IS.test(question)) return { plain }
  if (ABOUT_ONE.test(question)) return undefined
  return ASKS.test(question) || question.split(/\s+/u).length <= 5
    ? { plain }
    : undefined
}

/** Ordinary words that say which password it is. */
const WHICH =
  /^(?:wi-?fi|guests?|door|front|back|side|main|cabin|house|home|office|new|old|network|router|room|computer|laptop|phone|mobile|email|mail|app|account|admin|safe|building|the|my|our|your|gate|garage|online|customer|side)$/iu

/** Whether these words before "password" only say which one it is. */
function namesOne(before: string): boolean {
  const said = before.trim().split(/\s+/u)
  const [first = ""] = said
  return (
    before.trim() === "" ||
    (said.every((word) => WHICH.test(word) || !isOrdinary(word)) &&
      !(isToDo(first) && (said.length > 1 || !WHICH.test(first))))
  )
}

const LABEL = "((?:[\\p{L}\\p{N}'\\u2019&./-]{1,24}[ \\t]{1,3}){0,3})"
const ONLY_LABEL = new RegExp(
  `^\\W{0,5}(?:(?:this|that|it|here)(?:['\\u2019]s| is) )?${LABEL}(?:\\p{L}{1,12}-)?(?:(${WORD})|${LABELS_CODE})(?: (?:for|to|of|at|on) [^\\n]{1,40})?[.:!]?$`,
  "iu"
)

/** What a text names when it says only that: "wifi password", "This is the gate code." */
function namesOnly(text: string): Asked | undefined {
  const [first = ""] = text.trim().split(/\n/u, 1)
  if (first.length > 80) return undefined
  const match = ONLY_LABEL.exec(askedFor(first.trim()))
  return match !== null && namesOne(match[1] ?? "")
    ? { plain: match[2] !== undefined }
    : undefined
}

/** A name such as "Passwords" or "Wifi codes", and not one such as "Change passwords". */
const NAMES_SECRETS =
  /^(?!(?:change|check|clean|fix|forgot|lost|migrate|move|new|reset|rotate|set|sort|update|zip|area|postal) )(?:[\p{L}\p{N}-]{1,20} ){0,2}(?:pass ?(?:word|code|phrase)s?|pins?|codes|logins|credentials)(?: (?:and )?(?:pass ?(?:word|code|phrase)s?|pins?|codes|logins))?$/iu

/**
 * What the title of an item stands under, from the names it is filed under: in a list named
 * "Passwords" the title may be one, but not in "Greenhouse login team".
 */
export const filedAs = (
  ...names: readonly (string | null | undefined)[]
): string =>
  names
    .map((name) => foldText(name ?? "").trim())
    .filter((name) => {
      // "Dana's passwords (home)" is one as well.
      const plain = latinLetters(name)
        .replace(/\([^()]{0,100}\)|['\u2019]s\b/gu, " ")
        .replace(/[^\p{L}\p{N}'\u2019-]+/gu, " ")
        .trim()
      return (
        NAMES_SECRETS.test(plain) ||
        (ABROAD_WORD.test(plain) && namesOnly(plain)?.plain === true)
      )
    })
    .join("\n")

/** Who said it, before what they said: "Ada: ", "+1 555 0142: ". */
const SPEAKER =
  /^(?!https?:|it(?:['\u2019]?s| is)\b)\S{1,40}(?: \S{1,30}){0,3}?:[ \t]{1,5}/iu
const FILLER =
  /^(?:(?:hi|hey|hello|dear) \p{L}{2,20}[,!][ \t]{1,5})?(?:(?:yes|yeah|yep|yup|sure|ok|okay|oh|ah|hey|hi|so|well|um|hmm|sorry|i think|i believe|pretty sure)\b[,!.:]{0,3}[ \t]{1,5}){0,4}/iu
const IT_IS =
  /^(?:it(?:['\u2019]?s| is| was)|that(?:['\u2019]?s| is| would be)|(?:it )?should be|this is|the (?:password|code|pin) is|here(?:['\u2019]s| it is| you go)|try|use)[:,]?[ \t]{1,5}(?:(?:still|just|now) )?/iu
const DIGITS =
  /^[#*]?\d(?:[ -]?\d){2,11}[#*]?(?=[\s.,;:!?)]|$)(?!\s?(?:%|(?:minutes?|hours?|days?|people|dollars|euros|pounds|times|of)\b))/iu
/** A word with a digit in it, and no time or ordinal. */
const MIXED =
  /^(?!https?:|\d{1,2}(?:am|pm|st|nd|rd|th)\b)(?=\S{0,40}\d)(?=\S{0,40}\p{L})[^\s,;()"]{4,60}/iu
/** Where a sentence goes on after the answer: "it's x for the guests". */
const ON =
  /(?=[ \t]+(?:[-\u2013\u2014(|[]|(?:and|or|but|for|so|if|when|because|on|in|at|to|until|which|that|with|from)\b)|[.,;:!?)]{1,5}(?:\s|$)|\n)/iu

/** Where the next sentence starts when no dot ends the answer: "it's x  See you at nine". */
const NEXT_SENTENCE = /(?=[ \t]+(?:\p{Lu}|https?:)|[ \t]{2})/u

/** Words nobody would write in an answer that gives no password. */
const plainWords = (said: string): boolean => {
  const all = said.split(/[ \t]+/u)
  return (
    all.length <= 8 &&
    said.length >= 4 &&
    all.every((word) => /^\p{L}[\p{L}-]{1,29}$/u.test(word)) &&
    !all.some((word) => isOrdinary(word))
  )
}

/**
 * The password or code in a sentence that answers for one. `next` is for the one right after the
 * question or alone on its line: there, words alone count too.
 */
function answerIn(
  sentence: string,
  { plain }: Asked,
  next: boolean
): Span | undefined {
  const given = sentence.slice(0, 500)
  let at = /^[ \t>*_"'\u201C]{0,10}/u.exec(given)?.[0].length ?? 0
  const skip = (pattern: RegExp): boolean => {
    const length = pattern.exec(given.slice(at))?.[0].length ?? 0
    at += length
    return length > 0
  }
  const spoken = skip(SPEAKER)
  skip(FILLER)
  const told = skip(IT_IS)
  const rest = given.slice(at)
  const figure = (DIGITS.exec(rest) ?? MIXED.exec(rest))?.[0]
  if (figure !== undefined)
    return { start: at, end: at + figure.replace(/[.!?:]+$/u, "").length }
  if (!plain || !(told || next || spoken)) return undefined
  const [clause = ""] = rest.split(ON, 1)
  const [upTo = ""] =
    told && /^\p{Ll}/u.test(clause) && !plainWords(clause.trimEnd())
      ? clause.split(NEXT_SENTENCE, 1)
      : [clause]
  const said = upTo.trimEnd()
  // A name often stands first or alone: "Dana, are you there?"
  const goesOn = rest.slice(said.length).trim().length > 1
  const isName =
    /^\p{Lu}/u.test(said) && (goesOn || /\s/u.test(said) || isFirstName(said))
  return plainWords(said) &&
    !(isName && !told) &&
    (told || !/^\s+\p{L}/u.test(rest.slice(said.length)))
    ? { start: at, end: at + said.length }
    : undefined
}

/** Where the mail that a reply answers starts under it. */
const QUOTED =
  /(?:^|\n)(?:[ \t]{0,3}>|On [^\n]{5,200}(?:\n[^\n]{1,200})?wrote:|-{2,10} ?Original Message)/iu
const SIGNED_OFF =
  /^\W{0,5}(?:thanks|thank you|thx|best|cheers|regards|love|kind regards|sincerely)\W{0,5}$/iu
/** How many sentences after a question may hold the answer. */
const SOON = 5

/** The answers in a text to what it asks for, or to what it stands under. */
function answers(text: string, under: string): Told[] {
  const found: Told[] = []
  const parts = sentences(text)
  const quote = QUOTED.exec(text)?.index ?? text.length
  const above = under
    .split("\n")
    .slice(0, 20)
    .map((line) => asksFor(line) ?? namesOnly(line))
  // A reply stands above what it answers.
  const below =
    quote === 0 || quote === text.length
      ? []
      : parts
          .filter(({ at }) => at >= quote)
          .map(({ text: part }) => asksFor(part))
  const first = [...above, ...below].filter((asked) => asked !== undefined)
  let asked: Asked | undefined =
    first.length === 0 ? undefined : { plain: first.some(({ plain }) => plain) }
  let left = SOON
  let next = true
  // After an empty line, or after "Thanks", one word with a capital is a signature.
  let closing = false
  for (const { at, text: part } of parts) {
    const said = part.trim()
    if (said === "") continue
    const question = asksFor(part)
    const ended = /\n\s*\n/u.test(part)
    if (question !== undefined) {
      asked = question
      left = SOON
      next = true
      closing = ended
      continue
    }
    if (SIGNED_OFF.test(said)) {
      closing = true
      continue
    }
    const isLine =
      (at === 0 || text.charAt(at - 1) === "\n") &&
      (part.endsWith("\n") || at + part.length === text.length)
    const answer =
      asked === undefined ||
      left === 0 ||
      (closing && at > 0 && /^\p{Lu}\p{L}*$/u.test(said))
        ? undefined
        : answerIn(part, asked, next || isLine)
    if (answer !== undefined) {
      const span = { start: at + answer.start, end: at + answer.end }
      found.push({
        ...span,
        said: asked?.plain === true ? "password: " : "code: ",
        value: text.slice(span.start, span.end),
      })
      asked = undefined
    }
    left = Math.max(0, left - 1)
    // "Sure!" stands before the answer.
    next &&= said.length < 20 && said.split(/\s+/u).every(isOrdinary)
    closing = ended
  }
  return found
}

const LINE = "(?:^|(?<=\\n))[ \\t>*\\u2022-]{0,5}"
const LINE_END = "(?=[ \\t]{0,5}[.!]?[ \\t]{0,5}(?:\\n|$))"
const POINTS = "(?:[-=]{1,3}>|[:=\\u2013\\u2014\\u2192\\u21D2\\u279C-])"
/** "Wifi password orchardhouse", "Password (wifi) velvetorchard". */
const NOTED = new RegExp(
  `${LINE}${LABEL}(?:\\p{L}{1,12}-)?${WORD}(?:[ \\t]{1,3}\\([^()\\n]{1,20}\\))?[ \\t]{1,3}(\\S{4,80}?)${LINE_END}`,
  "giu"
)
/** "Garage keypad 4417", "Front door: 4417", "Buzzer 4417#". */
const OPENS = new RegExp(
  `${LINE}${LABEL}(?:${LOCK})(?: (?:code|pin))?[ \\t]{0,3}(${POINTS})?[ \\t]{0,3}([#*]?\\d{4,8}[#*]?)${LINE_END}`,
  "giu"
)
/** "wifi: velvetharbor". A wifi password has eight characters or more. */
const WIFI = new RegExp(
  `${LINE}${LABEL}wi-?fi[ \\t]{0,3}${POINTS}[ \\t]{0,3}(\\S{8,63}?)${LINE_END}`,
  "giu"
)
/** Longer than this, a text is no note, and a line of it may be the end of a sentence. */
const NOTE = 500

const isMadeUp = (word: string) =>
  /\d|\p{Ll}\p{Lu}|[!@#$%^&*_+=]/u.test(word) && !/:\/\//u.test(word)
/** A value that stands bare at the end of a note: made up, or a word that is no ordinary one. */
const standsBare = (value: string): boolean =>
  isMadeUp(value) ||
  (/^\p{Ll}[\p{L}-]*$/u.test(value) &&
    !isOrdinary(value) &&
    !isOrdinaryAbroad(value) &&
    !isFirstName(value))

/** What the lines of a short note give away without a word between. */
function noted(text: string): Told[] {
  if (text.length > NOTE) return []
  const of = (
    pattern: RegExp,
    said: string,
    accept: (match: RegExpExecArray, value: string) => boolean
  ): Told[] =>
    [...text.matchAll(pattern)].flatMap((match) => {
      const value = match.at(-1) ?? ""
      const end = match.index + match[0].length
      return namesOne(match[1] ?? "") && accept(match, value)
        ? [{ start: end - value.length, end, said, value }]
        : []
    })
  return [
    ...of(NOTED, "password: ", (_match, value) => standsBare(value)),
    ...of(
      OPENS,
      "code: ",
      // Without a sign, "alarm 0630" is a time and "garage 2027" a year.
      (match, value) =>
        match[2] !== undefined ||
        /[#*]/u.test(value) ||
        !(/^(?:19|20)\d{2}$/u.test(value) || /alarm/iu.test(match[0]))
    ),
    ...of(
      WIFI,
      "password: ",
      (_match, value) => isMadeUp(value) || !isOrdinary(value)
    ),
  ]
}

/** "login: dana / pw orchard". */
const WITH_LOGIN =
  /\b(?:user(?:name)?|login|email)[ \t]{0,5}[:=]?[ \t]{0,5}\S{1,80}[ \t]{0,5}[/,;|\u00B7][ \t]{0,5}(?:and[ \t]{1,5})?(?:pass(?:word|code)?|pwd?)[ \t]{1,20}(\S{3,80})/giu
/** The four groups of four letters of a password made for one app. */
const APP =
  /\bapp(?:lication)?[ -]?(?:specific )?password[^\n]{0,30}?(?<!\p{L})(\p{L}{4}(?:[ -]\p{L}{4}){3})(?!\p{L})/giu
const BACKUP =
  /\b(?:backup|recovery|scratch|emergency) codes?\b[\s\S]{0,400}/giu
const GROUPS =
  /(?<![\p{L}\p{N}-])[\p{L}\p{N}]{3,8}(?:-[\p{L}\p{N}]{3,8}){2,5}(?![\p{L}\p{N}-])/gu

/** What only its own shape gives away beside such a word. */
function shaped(text: string): Told[] {
  const login = [...text.matchAll(WITH_LOGIN)].flatMap((match): Told[] => {
    const value = (match[1] ?? "").replace(/[.,;:!?)]+$/u, "")
    const start = match.index + match[0].length - (match[1] ?? "").length
    return value.length < 3 || isOrdinary(value)
      ? []
      : [{ start, end: start + value.length, said: "password: ", value }]
  })
  const app = [...text.matchAll(APP)].flatMap((match): Told[] => {
    const value = match[1] ?? ""
    const end = match.index + match[0].length
    return value.split(/[ -]/u).filter(isOrdinary).length > 1
      ? []
      : [{ start: end - value.length, end, said: "password: ", value }]
  })
  const codes = [...text.matchAll(BACKUP)].flatMap((match) =>
    [...match[0].matchAll(GROUPS)].flatMap(({ 0: value, index }): Told[] => {
      const start = match.index + index
      const groups = value.split("-")
      return new Set(groups.map((group) => group.length)).size > 1 ||
        groups.some(isOrdinary)
        ? []
        : [{ start, end: start + value.length, said: "code: ", value }]
    })
  )
  return [...login, ...app, ...codes]
}

/** "Das Passwort f\u00FCr das WLAN ist x", "mot de passe : x", "contrase\u00F1a es x". */
const SAID_ABROAD = new RegExp(
  `(?:${ABROAD}|pass(?:word|code))(?!\\p{L})(?:[ \\t]{1,3}(?:f[\\u00FCu]r|vom|zum|des|der|du|de|del|della|do|da|per|pour|para|por|voor|van|\\u0434\\u043B\\u044F|\\u043E\\u0442|\\u043A)[ \\t][^\\n:=]{0,40}?)?(?:[ \\t]{0,5}([:=]|[-=]{1,3}>|\\u2192)|[ \\t]{1,5}([-\\u2013\\u2014])[ \\t]|[ \\t]{1,5}(?:ist|lautet|est|es|\\u00E9|\\u00E8|e['\\u2019]|is|\\u044D\\u0442\\u043E)[ \\t])[ \\t]{0,5}(?=\\S)`,
  "giu"
)
/** The value is in plain letters and signs, where the words around it are not. */
const SAID_NO_SPACES = new RegExp(
  `(?:${NO_SPACES})[\\s"'\\u300C]{0,3}(?:\\u662F|\\u4E3A|\\u70BA|\\u306F|[:=])[\\s"'\\u300C]{0,5}([\\x21-\\x7E]{3,80})`,
  "giu"
)

/** What is said to be a password in one of these languages. */
function abroad(text: string): Told[] {
  if (!ABROAD_WORD.test(text) && !/pass(?:word|code)/iu.test(text)) return []
  const spaced = [...text.matchAll(SAID_ABROAD)].flatMap((match): Told[] => {
    const { 0: said, 1: sign, index } = match
    // "The password is" and "password:" are read by the patterns for English.
    if (
      !ABROAD_WORD.test(said) &&
      (sign !== undefined || /\sis\s*$/iu.test(said))
    )
      return []
    const start = index + said.length
    const rest = text.slice(start, start + 300)
    const [word = ""] = /^\S{3,80}/u.exec(rest) ?? []
    const value = word.replace(/[.,;:!?)]+$/u, "")
    const ends =
      /^(?:[.,;:!?)]|\s*(?:$|\n)|\s+(?:und|et|y|e|en|and|f\u00FCr|pour|para|per|voor)\s)/iu.test(
        rest.slice(value.length)
      )
    if (sign === undefined)
      return value.length >= 3 &&
        (isMadeUp(value) ||
          (ends && !isOrdinaryAbroad(value) && !isOrdinary(value)))
        ? [{ start, end: start + value.length, said, value }]
        : []
    // After such a sign it is the password, spaces and all.
    const [line = ""] = rest.split("\n", 1)
    const whole = line.trimEnd()
    return whole.length < 3
      ? []
      : [{ start, end: start + whole.length, said, value: word }]
  })
  const close = [...text.matchAll(SAID_NO_SPACES)].map((match) => {
    const value = match[1] ?? ""
    const end = match.index + match[0].length
    return { start: end - value.length, end, said: "password: ", value }
  })
  return [...spaced, ...close]
}

/** Every password or code a text tells in one of these ways, by itself or under its title. */
export const toldIn = (text: string, under: string): Told[] => [
  ...answers(text, under),
  ...noted(text),
  ...shaped(text),
  ...abroad(text),
]

/**
 * The values in an item that only another part of it names: "4417" with the note "gate code". Only
 * a part that is nothing but the value counts.
 */
export function namedElsewhere(parts: readonly string[]): string[] {
  const names = parts.map(namesOnly)
  const count = names.filter((name) => name !== undefined).length
  const plain = names.filter((name) => name?.plain === true).length
  if (count === 0) return []
  return parts.flatMap((part, index) => {
    const value = part.trim()
    const own = names[index]
    if (value.length > 80 || count === (own === undefined ? 0 : 1)) return []
    const isPlain = plain > (own?.plain === true ? 1 : 0)
    const isCode = /^[#*]?\d(?:[ -]?\d){2,11}[#*]?$/u.test(value)
    // A single word with a capital is as often what the password is for: "Netflix".
    const isWord =
      isPlain &&
      (/^(?=\S*\d)(?=\S*\p{L})\S{6,80}$/u.test(value) ||
        (plainWords(value) &&
          !value
            .split(/\s+/u)
            .some((word) => isToDo(word) || isFirstName(word)) &&
          (!/\p{Lu}/u.test(value) || /^\p{Lu}\p{Ll}{9,}$/u.test(value))))
    return isCode || isWord ? [value] : []
  })
}

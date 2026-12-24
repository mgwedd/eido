import type { AccessHide } from "../generated/types"

// Takes the hidden kinds out of a text before a reader outside the Mac gets it (ADR 0023). The
// gate runs it on what leaves, and the owner's test bench runs the same function, so what they
// try is what happens. It works on patterns and on the names eido knows, so it errs towards
// hiding, and it is still a best effort: the screens say so. Passwords and sign-in codes go
// whatever the owner set.

export type HiddenKind = AccessHide | "secret"
export type AccessSegment = { text: string } | { hidden: HiddenKind }

export type MaskOptions = {
  hide: readonly AccessHide[]
  /** The people and companies on the item, as eido knows them. */
  names?: readonly string[]
  /** The owner's words for sensitive subjects, by subject. */
  terms: Readonly<Record<string, readonly string[]>>
  /**
   * The subject or title the text stands under. "Your sign-in code" over a bare "4829" is what says
   * that the number is one.
   */
  under?: string
}

const INVISIBLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/gu
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Folds look-alike characters, line breaks among them, and drops invisible ones, so neither hides
 * a match. */
export function foldText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u2028\u2029]/gu, "\n")
    .replace(INVISIBLE, "")
}

/**
 * `foldText`, with where each folded character stands in the raw text, so a match in the folded
 * text can be cut out of what the owner wrote.
 */
function foldWithPlaces(raw: string): {
  text: string
  from: (index: number) => number
  to: (index: number) => number
} {
  let text = ""
  const starts: number[] = []
  const ends: number[] = []
  for (const cluster of raw.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
    const folded = foldText(cluster[0])
    text += folded
    for (let i = 0; i < folded.length; i++) {
      starts.push(cluster.index)
      ends.push(cluster.index + cluster[0].length)
    }
  }
  return {
    text,
    from: (index) => starts[index] ?? raw.length,
    to: (index) => ends[index - 1] ?? 0,
  }
}

/** Sentences, each with the space after it. A title such as "Dr." does not end one. */
export function sentences(text: string): { at: number; text: string }[] {
  const found: { at: number; text: string }[] = []
  const ends = /(?:(?<![.!?])[.!?]+["')\]]{0,8}\s+|\n+)/g
  let start = 0
  for (const end of text.matchAll(ends)) {
    const stop = end.index + end[0].length
    if (
      /\b(?:Dr|Mr|Mrs|Ms|Prof|St|No|vs|e\.g|i\.e)$/i.test(
        text.slice(Math.max(start, end.index - 8), end.index)
      ) &&
      end[0].startsWith(".")
    )
      continue
    found.push({ at: start, text: text.slice(start, stop) })
    start = stop
  }
  if (start < text.length) found.push({ at: start, text: text.slice(start) })
  return found
}

/** The owner's words for sensitive subjects as one pattern, or undefined when there are none. */
function termPattern(terms: MaskOptions["terms"]): RegExp | undefined {
  const words = Object.values(terms)
    .flat()
    .map((term) => escape(term.trim()))
    .filter((term) => term !== "")
  return words.length === 0
    ? undefined
    : new RegExp(
        `(?<![\\p{L}\\p{N}])(?:${words.join("|")})(?![\\p{L}\\p{N}])`,
        "iu"
      )
}

/** Whether the text is about one of the owner's sensitive subjects. */
export function sensitiveText(
  text: string,
  terms: MaskOptions["terms"]
): boolean {
  return termPattern(terms)?.test(foldText(text)) ?? false
}

const SECRET_WORD =
  /\b(?:pass ?(?:word|code|phrase)|pwd|pin|cvv|cvc|otp|codes?|log(?:ging|ged)?[- ]?in|sign(?:ing|ed)?[- ]?in|one[- ]time|2fa|verif\w{1,12}|token|secret|api key|(?:recovery|seed) (?:key|phrase|words?)|combination|lock ?box|door code|gate code)\b/iu
/** A value a secret word points at: digits, spaced or not, or a word with a digit in it. */
const SECRET_VALUE =
  /(?<![\p{L}\p{N}])(?=[^\s]{0,40}\d)[^\s,;()"]{4,60}|\b\d(?:[ -]?\d){3,11}\b/gu
const ALONE = "(?<![\\p{L}\\p{N}])"
const ENDS = "(?![\\p{L}\\p{N}])"
/** "password", also at the end of a longer name such as "DB_PASSWORD" or "userPassword". */
const PASS_NAME = `(?:pass ?(?:word|code|phrase)s?|passwd|${ALONE}(?:pwd|pw))`
const PHRASE_NAME = `${ALONE}(?:recovery|seed) (?:key|phrase|words?)`
const KEY_NAME = `${ALONE}(?:pin|cvv2?|cvc2?|secret|token|(?:api|access|wi-?fi|network|security)[ _-]?key)`
/** What stands between a password's name and the password. */
const SIGN = `(?:\\s{0,20}(?:is|are|was|[:=|\\u2013\\u2014-])|['\\u2019]s(?=\\s)|\\s{1,20}(?:(?:will|should) be|(?:(?:is|was|has been|got) )?(?:set|reset|changed|updated) to)(?=\\s))`
const SAID_IS = new RegExp(
  `(?:${PASS_NAME}|${PHRASE_NAME}|${KEY_NAME})${ENDS}[*_"'\`]{0,3}(?:\\s{1,20}(?:for|to|you|i|we|that)\\s{1,20}[^\\n:=]{1,40}?)?${SIGN}{1,20}\\s{0,20}(?:(?:still|now|just|currently)\\s{1,20})?(?=\\S)`,
  "giu"
)
/** "pass: x" and "pw = x": too short a word to trust without the sign after it. */
const NO_PASSWORD_PASS =
  "(?<!\\b(?:boarding|mountain|season|guest|train|hall|bus|day|ski)[ \\t])"
const SAID_SHORT = new RegExp(
  `${ALONE}${NO_PASSWORD_PASS}(?:pass|pw)\\s{0,20}[:=]\\s{0,20}(?=\\S)`,
  "giu"
)
/** "username dana password x": said with no sign at all, next to who it is for. */
const SAID_BESIDE =
  /\b(?:user(?:name)?|login|email)[ \t]{1,20}(?!(?:the|your|you|my|me|our|us|a|an|and|or|for|with|this|that|his|her|their|them)\b)\S{1,80}[ \t]{1,20}(?:and[ \t]{1,20})?pass(?:word|code)?[ \t]{1,20}(?=\S)/giu
/** "I changed the password to x", but not "reset your password to continue". */
const SAID_SET =
  /\b(?:chang|set|reset|updat)\p{L}{0,4} (?:[\p{L}-]{1,20} ){0,4}pass(?:word|code|phrase) to\s{1,5}(?!(?:continue|log|sign|get|gain|regain|access|use|start|proceed|keep|make|avoid|protect|be|something|one|a|an|the|your|my|our)\b)(?=\S)/giu
/** "wifi Harbor, password x." in a list of what to know. */
const SAID_LISTED =
  /[,;(][ \t]{0,5}(?:and[ \t]{1,5})?pass(?:word|code)[ \t]{1,5}(?:\([^()\n]{1,20}\)[ \t]{1,5})?(?=\S{3,80}?[ \t]{0,5}(?:[.,;)\n]|$))/giu
/** "temp password VelvetHarbor2": a word that looks made up, with no sign before it. */
const SAID_BARE =
  /(?:[Pp]ass(?:word|code|phrase)|PASSWORD|[Pp]asswd|\b[Pp]wd|\b[Pp][Ww]|\bPIN|\bpin|\b[Cc][Vv][CcVv]2?)[ \t]{1,20}(?:\([^()\n]{1,20}\)[ \t]{1,5})?(?=\S)/gu
/** What stands after these is the secret whole, spaces and all. */
const SECRET_REST: readonly RegExp[] = [
  new RegExp(
    `(?:${PASS_NAME}|${PHRASE_NAME})${ENDS}(?![ \\t]{1,5}(?:reset|policy|manager|rules|help|changes?|requirements)\\b)[^\\n:=]{0,40}[:=][ \\t]{0,20}([^\\n]{3,300})`,
    "giu"
  ),
  new RegExp(
    `${ALONE}${NO_PASSWORD_PASS}pass[ \\t]{0,20}[:=][ \\t]{0,20}([^\\n]{3,300})`,
    "giu"
  ),
  /(?:pass ?(?:word|code|phrase)|\bpwd|\bpin)\b[^\n"\u201C]{0,40}["\u201C]([^"\u201D\n]{3,80})/giu,
  /(?:pass ?(?:word|code|phrase)|\bpwd|\bpin)\b[^\n'\u2018]{0,20}\s['\u2018]([^'\u2019\n]{3,80})['\u2019]/giu,
  // A code of letters alone, which only its capitals tell from a word.
  /\b[Cc](?:ode|ODE)s?\b[ \t]{0,20}(?:is|are|:|=|-){1,20}\s{0,20}([A-Z0-9][A-Z0-9-]{3,30})\b/gu,
  // A line that says only what it is, with the password alone on the next one.
  /(?:^|\n)[ \t]{0,8}(?:[\p{L}\p{N}-]{1,20} ){0,3}pass ?(?:word|code|phrase)s?[ \t]{0,8}\n[ \t]{0,8}(\S{3,80})[ \t]{0,8}(?=\n|$)/giu,
  // The words of a recovery phrase, in a row on the next line, or one to a line.
  /\b(?:recovery|seed) (?:phrase|words?)\b[^\n]{0,20}\n[ \t]{0,8}((?:\p{Ll}{2,20}[ ,]{1,2}){3,30}\p{Ll}{2,20})/giu,
  /\b(?:recovery|seed) (?:phrase|words?)\b[^\n]{0,60}\n((?:[ \t]{0,8}(?:\d{1,2}[.):]?[ \t]{1,5})?[\p{L}\p{N}]{2,20}[ \t]{0,8}(?:\n|$)){2,30})/giu,
]
/** "x is my wifi password." */
const SAID_BEFORE =
  /(?<!\S)(?!(?:this|that|it|what|here|which|where|one|below|there|who|mine|yours)\b)(\S{3,80}) is (?:my|the|our|your) (?:[\p{L}-]{1,20} ){0,3}pass(?:word|code|phrase)\b/giu
/** Looks made up: a digit, a sign, or a capital inside the word. */
const MADE_UP = /\d|\p{Ll}\p{Lu}|[!@#$%^&*_+=]\S/u
/** A made-up word and the words that belong to it, up to one that a sentence goes on with. */
const MADE_UP_RUN =
  /^\S+(?:(?<![.,;:!?)])[ \t](?!(?:and|or|but|for|so|if|ok|okay|please|thanks|then|when|because|on|in|at|to|until|which|that|now|you|we|i|it|is|was|the|a|by|from|with|today|tonight|tomorrow|here|there|still|again)\b|[-\u2013\u2014(|])\S+){0,6}/iu
/** A password of plain words can be of any length, so it runs to the end of what is said. */
const CLAUSE =
  /^(?:(?![.,;:!?)]+(?:\s|$))[^\n|]){1,200}(?:, \p{Ll}{2,20}(?=[.,\n]|$)){0,24}/u
const PASS_WORD = new RegExp(PASS_NAME, "iu")
const PHRASE_WORD = new RegExp(`pass ?phrase|${PHRASE_NAME}`, "iu")
const QUOTES: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  "\u201C": "\u201D",
  "\u201E": "\u201C",
  "\u2018": "\u2019",
  "`": "`",
  "\u00AB": "\u00BB",
}
/**
 * What is said about a password, not a password: "the password is wrong". At a sentence's end, or
 * with a word after it that no password goes on with.
 */
const ABOUT_SECRET =
  /^(?:(?:the same|not (?:right|correct|working|valid|safe)|wrong|right|correct|incorrect|invalid|expired|required|needed|missing|different|safe|secure|weak|strong|reset|changed|gone|stored|saved|hidden|sent|kept|encrypted)(?:(?=\s{0,20}(?:[.,;:!?)]|\n|$))|\s(?:to|by|for|in|on|at|with|every|when|before|after|until|from|again)\b)|(?:working|something|somewhere|what|whatever|never|about)\b)/iu

const PASSWORD_WORD =
  /\b(?:pass ?(?:word|code|phrase)s?|passwd|pwd|pin|(?:recovery|seed) (?:key|phrase|words?)|log[- ]?in|combination)\b/iu

/** What mail about a password says of it ("your password was changed") without giving one. */
const NOT_A_PASSWORD =
  /^(?:about|again|also|already|always|an|any|being|changed|correct|created|due|encrypted|expired|expiring|for|going|hidden|incorrect|invalid|just|kept|long|lost|missing|needed|never|no|not|now|ok|okay|only|out|please|private|protected|recently|removed|required|reset|safe|same|secret|secure|sent|set|still|stolen|stored|strong|successfully|temporary|that|the|too|unchanged|updated|used|valid|weak|what|wrong|your)[.!?]*$/iu
type Span = { from: number; to: number }

type Said = Span & { said: string; value: string }

/** Every password someone wrote down as one, whole: a quoted one to its closing quote. */
function secretsSaid(text: string): Said[] {
  const rest = [...SECRET_REST, SAID_BEFORE].flatMap((pattern) =>
    [...text.matchAll(pattern)].map((match): Said => {
      const value = match[1] ?? ""
      const from =
        match.index +
        (pattern === SAID_BEFORE ? 0 : match[0].lastIndexOf(value))
      return { from, to: from + value.length, said: match[0], value }
    })
  )
  const said = [
    SAID_IS,
    SAID_SHORT,
    SAID_SET,
    SAID_BESIDE,
    SAID_LISTED,
    SAID_BARE,
  ].flatMap((pattern) =>
    [...text.matchAll(pattern)].flatMap((match) => {
      const from = match.index + match[0].length
      const rest = text.slice(from, from + 300)
      const word = /^\S+/u.exec(rest)?.[0] ?? ""
      if (
        ABOUT_SECRET.test(rest) ||
        ((pattern === SAID_BESIDE || pattern === SAID_LISTED) &&
          NOT_A_PASSWORD.test(word)) ||
        (pattern === SAID_BARE && !MADE_UP.test(word))
      )
        return []
      const close = QUOTES[rest.charAt(0)]
      const quoted = close === undefined ? -1 : rest.indexOf(close, 1)
      const line = rest.split("\n", 1)[0] ?? ""
      const length =
        quoted > 1
          ? // What is stuck to the closing quote belongs to it.
            quoted +
            1 +
            (/^[^\s.,;:!?)}\]]*/u.exec(rest.slice(quoted + 1))?.[0].length ?? 0)
          : PHRASE_WORD.test(match[0])
            ? line.trimEnd().length
            : PASS_WORD.test(match[0]) && !MADE_UP.test(word)
              ? (CLAUSE.exec(rest)?.[0].trimEnd().length ?? 0)
              : (MADE_UP_RUN.exec(rest)?.[0].length ?? 0)
      if (length < 3) return []
      return [{ from, to: from + length, said: match[0], value: word }]
    })
  )
  return [...said, ...rest]
}

/** The name and password in "https://dana:x@site.example". */
function signInsInLinks(text: string): Span[] {
  return [
    ...text.matchAll(
      /(?<=:\/\/)[^\s/:@]{0,64}:[^\s@]{1,200}(?:@[^\s/@]{1,200})?(?=@)/gu
    ),
  ].map((match) => ({
    from: match.index,
    to: match.index + match[0].length,
  }))
}

/** Links with a long random part, which sign someone in or reset something. */
function signInLinks(text: string): Span[] {
  return [...text.matchAll(/\bhttps?:\/\/[^\s<>"']+/giu)].flatMap((match) =>
    match[0]
      .split(/[/?&=#]/u)
      .some((part) => /[\w-]{16}/u.test(part) && /\d/u.test(part))
      ? [{ from: match.index, to: match.index + match[0].length }]
      : []
  )
}

const isWordChar = (char: string) => /[\p{L}\p{N}]/u.test(char)

/** The same password anywhere else in the text, and marks that touch as one. */
function wholeSecrets(text: string, found: readonly Span[]): Span[] {
  const values = new Set(
    found
      .flatMap(({ from, to }) => {
        const value = text.slice(from, to)
        return [value, value.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")]
      })
      .filter(
        (value) =>
          (value.length > 3 ||
            (value.length === 3 && !/^\p{L}+$/u.test(value))) &&
          !NOT_A_PASSWORD.test(value)
      )
  )
  const again: Span[] = []
  // Some letters change length in lower case, and places would shift.
  const lower = text.toLowerCase()
  const searched = lower.length === text.length ? lower : text
  for (const said of values) {
    const value = searched === text ? said : said.toLowerCase()
    for (
      let from = searched.indexOf(value);
      from !== -1;
      from = searched.indexOf(value, from + value.length)
    ) {
      const to = from + value.length
      const inWord =
        (isWordChar(text.charAt(from - 1)) && isWordChar(value.charAt(0))) ||
        (isWordChar(text.charAt(to)) &&
          isWordChar(value.charAt(value.length - 1)))
      if (!inWord) again.push({ from, to })
    }
  }
  const joined: Span[] = []
  for (const one of [...found, ...again].sort((a, b) => a.from - b.from)) {
    const last = joined.at(-1)
    if (last !== undefined && one.from <= last.to)
      last.to = Math.max(last.to, one.to)
    else joined.push({ from: one.from, to: one.to })
  }
  return joined
}

const PASSWORD_SAID =
  /\b(?:pass(?: ?(?:word|code|phrase)|wd)|pwd?|recovery (?:key|phrase)|seed phrase)\b/iu

/**
 * Whether a text holds a password someone wrote down: what the password manager advice is shown
 * for. It answers yes or no and never hands the password on. A sign-in code that a site sent is
 * not one: it is gone in minutes.
 */
export function holdsPassword(raw: string): boolean {
  return secretsSaid(foldText(raw)).some(
    ({ said, value }) => PASSWORD_SAID.test(said) && !NOT_A_PASSWORD.test(value)
  )
}

const SECRETS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]{3,40}-----[\s\S]{0,8000}?(?:-----END [A-Z ]{3,40}-----|$)/g,
  /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abprs]|AKIA|AIza|eyJ)[-_A-Za-z0-9.]{12,}/g,
  /\b\d{3}-\d{2}-\d{4}\b/g,
]

const NUMBERS: readonly RegExp[] = [
  /\b(?:account|acct|card|policy|case|booking|order|invoice|reference|ref|confirmation|member|membership|routing|iban|passport|licen[cs]e|vin|tracking|ending(?: in)?)\b(?:\s{1,20}(?:number|no\.?|id|code|ending(?: in)?|#))?\s{0,20}[:#]?\s{0,20}[A-Z0-9-]{0,20}\d[A-Z0-9-]{0,30}(?:[ ][A-Z0-9-]{0,20}\d[A-Z0-9-]{0,30}){0,8}/giu,
  /\b[A-Z]{2}\d{2}[ ]?(?:[A-Z0-9]{4}[ ]?){2,7}[A-Z0-9]{0,4}\b/g,
  /(?<![\d$\u20AC\u00A3\u00A5.,])\d(?:[ .-]?\d){7,}(?![\d,])/g,
  /(?<![\d$\u20AC\u00A3\u00A5.,])\d{5,}(?![\d,])/g,
  /\b(?=[A-Z0-9-]{0,40}\d)(?=[A-Z0-9-]{0,40}[A-Z])[A-Z0-9][A-Z0-9-]{4,40}\b/g,
]

const CONTACT: readonly RegExp[] = [
  /[^\s<>()[\]"',;:&]{1,64}@[^\s<>()[\]"',;:&]{1,253}/gu,
  /[\p{L}\p{N}._%+-]{1,64}\s{0,20}[[({]\s{0,20}at\s{0,20}[\])}]\s{0,20}[\p{L}\p{N}.-]{1,100}(?:\s{0,20}[[({]\s{0,20}dot\s{0,20}[\])}]\s{0,20}[\p{L}\p{N}-]{1,60}){0,4}/giu,
  /[\p{L}\p{N}._%+-]{1,64}\s{1,20}at\s{1,20}[\p{L}\p{N}-]{1,60}(?:\s{1,20}dot\s{1,20}[\p{L}\p{N}-]{1,60}){1,4}/giu,
  /\b(?:https?:\/\/|www\.)[^\s<>"']+/giu,
  /\b[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,62}){0,3}\.(?:com|org|net|io|co|us|uk|gov|edu|info|biz|app|dev|me|ai|invalid|example)\b(?:\/[^\s<>"']*)?/giu,
  /(?<![\d$\u20AC\u00A3\u00A5.,])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)|\d{2,4})[ .-]\d{3,4}[ .-]?\d{3,4}(?!\d)/g,
  /(?<!\d)\d{3}[ .-]\d{4}(?!\d)/g,
  /\+\d[\d ().-]{6,20}\d/g,
  /\b\d{1,6}[A-Za-z]?\s{1,20}(?:[\p{Lu}\d][\p{L}\d.'\u2019-]{0,40}\s{1,20}){1,4}(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|place|pl|way|highway|hwy|terrace|parkway|pkwy|circle|square|sq)\b\.?(?:,?\s{1,20}(?:apt|apartment|unit|suite|ste|#)\.?\s{0,20}[\p{L}\d-]{1,8})?/giu,
  /\bP\.? ?O\.? Box \d{1,8}\b/giu,
]

const CURRENCY =
  "usd|eur|gbp|cad|aud|nzd|chf|jpy|dollars?|euros?|pounds?|bucks|cents"
const MONEY =
  /(?:[$\u20AC\u00A3\u00A5\u20B9]|\b(?:usd|eur|gbp|cad|aud|us\$)\s?)\s?-?\d[\d.,]{0,20}\d?(?:\s?(?:k|m|bn|million|billion|thousand))?\b/giu
const AMOUNTS: readonly RegExp[] = [
  MONEY,
  new RegExp(
    `\\b\\d[\\d.,]{0,20}(?:\\s?(?:k|m|million|billion|thousand))?\\s?(?:${CURRENCY})\\b`,
    "giu"
  ),
  /\b\d{1,3}(?:\.\d{1,3})?\s?(?:%|percent\b)/giu,
]

const DAY =
  "mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?"
const MONTH =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?"
const WHEN: readonly RegExp[] = [
  new RegExp(`\\b(?:${DAY})s?\\b`, "giu"),
  new RegExp(
    `\\b(?:${MONTH})\\.?\\s{1,20}\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s{1,20}\\d{4})?\\b|\\b\\d{1,2}(?:st|nd|rd|th)?\\s{1,20}(?:of\\s{1,20})?(?:${MONTH})\\b(?:,?\\s{1,20}\\d{4})?|\\b(?:${MONTH})\\s{1,20}\\d{4}\\b`,
    "giu"
  ),
  /\b\d{4}-\d{2}-\d{2}(?:T[\d:.]{4,12}(?:Z|[+-]\d{2}:?\d{2})?)?/g,
  /\b\d{1,2}[/.]\d{1,2}(?:[/.]\d{2,4})?\b/g,
  /\b\d{1,2}(?::\d{2}){1,2}\s?(?:[ap]\.?m\.?)?|\b\d{1,2}\s?[ap]\.?m\b\.?/giu,
  /\b(?:today|tonight|tomorrow|yesterday|(?:this|next|last)\s{1,20}(?:week(?:end)?|month|year|morning|afternoon|evening|spring|summer|fall|autumn|winter))\b/giu,
  /(?<=\b(?:in|at|near|from|to|outside|behind)\s)\p{Lu}[\p{L}'\u2019-]{1,60}(?:\s{1,20}\p{Lu}[\p{L}'\u2019-]{1,60}){0,3}/gu,
]

const PLAIN_FIGURES: readonly RegExp[] = [
  MONEY,
  new RegExp(
    `\\b(?:${MONTH})\\.?\\s{1,20}\\d{1,2}(?:st|nd|rd|th)?,?\\s{1,20}\\d{4}\\b|\\b\\d{1,2}\\s{1,20}(?:${MONTH})\\s{1,20}\\d{4}\\b`,
    "giu"
  ),
  /\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g,
  /\b\d{1,2}:\d{2}\s?[ap]\.?m\b/giu,
]

// Day and month names are not people, apart from the few that also are (April, May, June, August).
const NOT_NAMES =
  "Mon|Monday|Tue|Tues|Tuesday|Wed|Wednesday|Thu|Thurs|Thursday|Fri|Friday|Sat|Saturday|Sun|Sunday|January|February|March|July|September|October|November|December"
const WORD = `(?!(?:${NOT_NAMES})s?\\b)\\p{Lu}[\\p{L}\\p{M}'\\u2019-]{1,60}`
const PEOPLE: readonly RegExp[] = [
  new RegExp(
    `\\b(?:Dr|Mr|Mrs|Ms|Mx|Prof|Rev|Judge|Officer|Aunt|Uncle)\\.?\\s{1,20}${WORD}(?:\\s{1,20}${WORD}){0,2}`,
    "gu"
  ),
  /\b(?:mom|mum|mother|dad|father|wife|husband|partner|sister|brother|son|daughter|girlfriend|boyfriend|grandma|grandpa)\b/giu,
  // Two or three capitalised words together, or one that does not start a sentence.
  new RegExp(
    `${WORD}(?:\\s{1,20}(?:de|la|van|von|der|of)?\\s?${WORD}){1,2}`,
    "gu"
  ),
  new RegExp(`(?<=[\\p{Ll}\\d,;:&]\\s)${WORD}`, "gu"),
  // A name alone on a line, as a greeting or a signature.
  new RegExp(`(?<=^|\\n)\\s{0,8}${WORD}\\s{0,20},?\\s{0,20}(?=\\n|$)`, "gu"),
]

function nameParts(names: readonly string[]): RegExp[] {
  return names.flatMap((name) => {
    const parts = foldText(name)
      .split(/[^\p{L}\p{M}\p{N}'\u2019-]+/u)
      .filter((part) => [...part].length >= 2)
    return [...new Set([parts.join(" "), ...parts])]
      .filter((part) => part !== "")
      .map(
        (part) =>
          new RegExp(
            `(?<![\\p{L}\\p{N}])${escape(part).replaceAll(" ", "[\\s,.]+")}(?:['\\u2019]s)?(?![\\p{L}\\p{N}])`,
            "giu"
          )
      )
  })
}

/** The kinds in the order a stretch is named when two of them cover it. */
const FIRST: readonly HiddenKind[] = [
  "secret",
  "sensitive",
  "contact",
  "numbers",
  "amounts",
  "people",
  "when",
]

/** Where a detail stands. Places can overlap. */
export type PrivatePlace = { kind: HiddenKind; from: number; to: number }

/** Every detail of the kinds asked for, in the folded text. Marks can overlap. */
function findMarks(text: string, options: MaskOptions): PrivatePlace[] {
  const marks: PrivatePlace[] = []
  const mark = (kind: HiddenKind, from: number, to: number) => {
    if (to > from) marks.push({ kind, from, to })
  }
  const markAll = (kind: HiddenKind, patterns: readonly RegExp[]) => {
    for (const pattern of patterns)
      for (const match of text.matchAll(pattern))
        mark(kind, match.index, match.index + match[0].length)
  }

  const secrets: Span[] = [
    ...secretsSaid(text),
    ...signInLinks(text),
    ...signInsInLinks(text),
    ...SECRETS.flatMap((pattern) =>
      [...text.matchAll(pattern)].map((match) => ({
        from: match.index,
        to: match.index + match[0].length,
      }))
    ),
  ]
  // An amount or a full date beside the word "code" is just that: no part of it is the code.
  const plain = PLAIN_FIGURES.flatMap((pattern) =>
    [...text.matchAll(pattern)].map((match) => ({
      from: match.index,
      to: match.index + match[0].length,
    }))
  )
  const under = foldText(options.under ?? "")
  const titled = SECRET_WORD.test(under)
  const parts = sentences(text)
  // Under a title such as "Wifi password", a word alone on its line is the password, and so is a
  // row of plain words that is no sentence.
  if (PASSWORD_WORD.test(under))
    for (const part of parts)
      if (
        /^\S{3,80}$|^[\p{Ll}\d-]{2,20}(?:[ ,]{1,2}[\p{Ll}\d-]{2,20}){1,29}$/u.test(
          part.text.trim()
        )
      )
        secrets.push({
          from: part.at,
          to: part.at + part.text.trimEnd().length,
        })
  parts.forEach((part, index) => {
    // The value often stands on the next line.
    const near =
      titled ||
      [parts[index - 1], part].some(
        (one) => one !== undefined && SECRET_WORD.test(one.text)
      )
    if (!near) return
    for (const match of part.text.matchAll(SECRET_VALUE)) {
      const from = part.at + match.index
      if (!plain.some((one) => from >= one.from && from < one.to))
        secrets.push({ from, to: from + match[0].length })
    }
  })
  for (const { from, to } of wholeSecrets(text, secrets))
    mark("secret", from, to)

  const hidden = new Set<AccessHide>(options.hide)
  const about = hidden.has("sensitive") ? termPattern(options.terms) : undefined
  if (about !== undefined)
    for (const part of parts)
      if (about.test(part.text))
        mark("sensitive", part.at, part.at + part.text.trimEnd().length)
  if (hidden.has("contact")) markAll("contact", CONTACT)
  if (hidden.has("numbers")) markAll("numbers", NUMBERS)
  if (hidden.has("amounts")) markAll("amounts", AMOUNTS)
  if (hidden.has("when")) markAll("when", WHEN)
  if (hidden.has("people"))
    markAll("people", [...nameParts(options.names ?? []), ...PEOPLE])
  return marks
}

/** Every detail of the kinds asked for, with its place in the raw text. Marks can overlap. */
export function privatePlaces(
  raw: string,
  options: MaskOptions
): PrivatePlace[] {
  const folded = foldWithPlaces(raw)
  return findMarks(folded.text, options).map(({ kind, from, to }) => ({
    kind,
    from: folded.from(from),
    to: folded.to(to),
  }))
}

/** A stretch of a text that a reader does not get. `value` stays on the Mac. */
export type PrivateStretch = {
  at: number
  kind: HiddenKind
  value: string
}

/**
 * Finds what is hidden in a text: the one finder in eido (ADR 0023). Whether a stretch is dropped,
 * or swapped for a stand-in that can be turned back, is up to who asked. `text` is what the
 * stretches are counted in: the text with look-alike and invisible characters folded.
 */
export function findPrivate(
  raw: string,
  options: MaskOptions
): { text: string; stretches: PrivateStretch[] } {
  const text = foldText(raw)
  const cover = new Array<HiddenKind | undefined>(text.length)
  for (const { kind, from, to } of findMarks(text, options))
    for (let i = from; i < to; i++) {
      const held = cover[i]
      if (held === undefined || FIRST.indexOf(kind) < FIRST.indexOf(held))
        cover[i] = kind
    }

  const stretches: PrivateStretch[] = []
  for (let i = 0; i < text.length;) {
    const kind = cover[i]
    let end = i + 1
    while (end < text.length && cover[end] === kind) end++
    if (kind !== undefined)
      stretches.push({ at: i, kind, value: text.slice(i, end) })
    i = end
  }
  return { text, stretches }
}

/** Splits a text into what a reader gets and what is hidden from it. */
export function maskText(raw: string, options: MaskOptions): AccessSegment[] {
  const { text, stretches } = findPrivate(raw, options)
  const out: AccessSegment[] = []
  let at = 0
  for (const stretch of stretches) {
    if (stretch.at > at) out.push({ text: text.slice(at, stretch.at) })
    out.push({ hidden: stretch.kind })
    at = stretch.at + stretch.value.length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

/** The masked text as an outside reader gets it: every hidden stretch reads the same. */
export function maskedText(segments: readonly AccessSegment[]): string {
  return segments
    .map((segment) => ("text" in segment ? segment.text : "[hidden]"))
    .join("")
    .replace(/\[hidden\](?:[ ,]{0,2}\[hidden\])+/g, "[hidden]")
}

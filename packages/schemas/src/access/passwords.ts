// The passwords, sign-in codes and keys that someone wrote into a text (ADR 0023). They are hidden
// from every outside reader whatever the owner set, so this errs towards taking too much. Every
// pattern here runs on mail that anyone can send, so every repeat in one is bounded.

const SECRET_WORD =
  /\b(?:pass ?(?:word|code|phrase)|pwd|pin|cvv|cvc|otp|codes?|log(?:ging|ged)?[- ]?in|sign(?:ing|ed)?[- ]?in|one[- ]time|2fa|verif\w{1,12}|token|secret|api key|(?:recovery|seed) (?:key|phrase|words?)|combination|lock ?box|door code|gate code)\b/iu
/** A value a secret word points at: digits, spaced or not, or a word with a digit in it. */
const SECRET_VALUE =
  /(?<![\p{L}\p{N}])(?=[^\s]{0,40}\d)[^\s,;()"]{4,60}|\b\d(?:[ -]?\d){3,11}\b/gu
// Beside a letter of another script a word still stands alone, so \b counts too.
const ALONE = "(?:(?<![\\p{L}\\p{N}])|\\b)"
const ENDS = "(?:(?![\\p{L}\\p{N}])|\\b)"
/** "password", also at the end of a longer name such as "DB_PASSWORD" or "userPassword". */
const PASS_NAME = `(?:pass ?(?:word|code|phrase)s?|passwd|${ALONE}(?:pwd|pw))`
const PHRASE_NAME = `${ALONE}(?:recovery|seed) (?:key|phrase|words?)`
const KEY_NAME = `${ALONE}(?:pin|cvv2?|cvc2?|secret|token|(?:api|access|wi-?fi|network|security)[ _-]?key)`
/** What stands between a password's name and the password. */
const SIGN = `(?:\\s{0,200}(?:(?:is|are|was)(?![\\p{L}\\p{N}])|[:=|\\u2013\\u2014-])|['\\u2019]s(?=\\s)|\\s{1,20}(?:(?:will|should) be|(?:(?:is|was|has been|got) )?(?:set|reset|changed|updated) to)(?=\\s))`
const SAID_IS = new RegExp(
  `(?:${PASS_NAME}|${PHRASE_NAME}|${KEY_NAME})${ENDS}[*_"'\`]{0,3}(?:\\s{1,20}(?:for|to|you|i|we|that)\\s{1,20}[^\\n:=]{1,40}?)?${SIGN}{1,20}\\s{0,200}(?:(?:still|now|just|currently)\\s{1,20})?(?=\\S)`,
  "giu"
)
/**
 * "password iskestrel": the space after "is" was one that does not show, or the password starts that
 * way. It is hidden from the "is" on.
 */
const SAID_JOINED = new RegExp(
  `(?:${PASS_NAME}|${PHRASE_NAME}|${KEY_NAME})${ENDS}\\s{1,200}(?=(?:is|are|was)[\\p{L}\\p{N}]{3})(?!(?:is|are|was)n['\u2019]?t(?!\\p{L})|issu(?:e|es|ed|er|ing)(?!\\p{L})|areas?(?!\\p{L}))`,
  "giu"
)
/** "pass: x" and "pw = x": too short a word to trust without the sign after it. */
const NO_PASSWORD_PASS =
  "(?<!\\b(?:boarding|mountain|season|train|bus|day|ski)[ \\t])"
const SAID_SHORT = new RegExp(
  `${ALONE}${NO_PASSWORD_PASS}(?:pass|pw)\\s{0,20}[:=]\\s{0,200}(?=\\S)`,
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
    `(?:${PASS_NAME}|${PHRASE_NAME})${ENDS}[^\\n:=]{0,40}[:=][ \\t]{0,20}([^\\n]{3,300})`,
    "giu"
  ),
  new RegExp(
    `${ALONE}${NO_PASSWORD_PASS}pass[ \\t]{0,20}[:=][ \\t]{0,20}([^\\n]{3,300})`,
    "giu"
  ),
  /(?:pass ?(?:word|code|phrase)|\bpwd|\bpin)\b[^\n"\u201C]{0,40}["\u201C]([^"\u201D\n]{3,80})/giu,
  /(?:pass ?(?:word|code|phrase)|\bpwd|\bpin)\b[^\n'\u2018]{0,20}\s['\u2018]([^'\u2019\n]{3,80})['\u2019]/giu,
  // A code of letters alone, which only its capitals tell from a word.
  /\b[Cc](?:ode|ODE)s?\b[ \t]{0,20}(?:is|are|was|came|:|=|-){1,20}\s{0,20}([A-Z0-9][A-Z0-9-]{3,30})\b/gu,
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
  /^(?:(?![.,;:!?)]+(?:\s|$)|\s{1,20}\|)[^\n]){1,200}(?:, \p{Ll}{2,20}(?=[.,\n]|$)){0,24}/u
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
 * with a word after it that no password goes on with. After a sign such as ":" it is the password.
 */
const ABOUT_SECRET =
  /^(?:(?:the same|not (?:right|correct|working|valid|safe)|wrong|right|correct|incorrect|invalid|expired|required|needed|missing|different|safe|secure|weak|strong|reset|changed|gone|stored|saved|hidden|sent|kept|encrypted)(?:(?=\s{0,20}(?:[.,;:!?)]{1,20}(?:\s|$)|\n|$))|\s(?:to|by|for|in|on|at|with|every|when|before|after|until|from|again)(?=[\s.,;:!?)]|$))|(?:working|something|somewhere|what|whatever|never|about)(?=[.,;:!?)]{0,20}(?:$|\s{1,20}(?:$|(?:i|you|we|they|he|she|it|the|a|an|that|this|to|is|was|be|been|sent|shared|stored|shown|given|asked|else|like|and|but|or|as|again|now|yesterday|today)\b))))/iu
/** The sign before a value says that it is one, whatever the word is. */
const SAID_WITH_SIGN = /[:=|]\s{0,200}$/u

const PASSWORD_WORD =
  /\b(?:pass ?(?:word|code|phrase)s?|passwd|pwd|pin|(?:recovery|seed) (?:key|phrase|words?)|log[- ]?in|combination)\b/iu

/** What mail about a password says of it ("your password was changed") without giving one. */
const NOT_A_PASSWORD =
  /^(?:about|again|also|already|always|an|any|being|changed|correct|created|due|encrypted|expired|expiring|for|going|hidden|incorrect|invalid|just|kept|long|lost|missing|needed|never|no|not|now|ok|okay|only|out|please|private|protected|recently|removed|required|reset|safe|same|secret|secure|sent|set|still|stolen|stored|strong|successfully|temporary|that|the|too|unchanged|updated|used|valid|weak|what|wrong|your)[.!?]*$/iu
export type Span = { from: number; to: number }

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
    SAID_JOINED,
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
        (ABOUT_SECRET.test(rest) && !SAID_WITH_SIGN.test(match[0])) ||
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

/** The name and password in "https://dana:x@site.example", and the password by itself. */
function signInsInLinks(text: string): Span[] {
  return [
    ...text.matchAll(
      /(?<=:\/\/)([^\s/:@]{0,64}:)[^\s@]{1,200}(?:@[^\s/@]{1,200})?(?=@)/gu
    ),
  ].flatMap((match) => {
    const to = match.index + match[0].length
    return [
      { from: match.index, to },
      { from: match.index + (match[1] ?? "").length, to },
    ]
  })
}

/** Links with a long random part, which sign someone in or reset something. */
function signInLinks(text: string): Span[] {
  return [...text.matchAll(/\bhttps?:\/\/[^\s<>"']+/giu)].flatMap((match) =>
    [...match[0].split(/[/?&=]/u), ...match[0].split(/[/?&=#]/u)].some(
      (part) => /[\w-]{16}/u.test(part) && /\d/u.test(part)
    )
      ? [{ from: match.index, to: match.index + match[0].length }]
      : []
  )
}

const isWordChar = (char: string) => /[\p{L}\p{N}]/u.test(char)

/** A value without the signs around it. */
function bare(value: string): string {
  let from = 0
  let to = value.length
  while (from < to && !isWordChar(value.charAt(from))) from++
  while (to > from && !isWordChar(value.charAt(to - 1))) to--
  return value.slice(from, to)
}

/** The same password anywhere else in the text, and marks that touch as one. */
function wholeSecrets(text: string, found: readonly Span[]): Span[] {
  const values = new Set(
    found
      .flatMap(({ from, to }) => {
        const value = text.slice(from, to)
        return [value, bare(value)]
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
  // By how they start and how long they are, so the text is read once for all of them.
  const byStart = new Map<string, Map<number, Set<string>>>()
  for (const said of values) {
    const value = searched === text ? said : said.toLowerCase()
    const start = value.slice(0, 3)
    const lengths = byStart.get(start) ?? new Map<number, Set<string>>()
    byStart.set(start, lengths)
    const held = lengths.get(value.length) ?? new Set<string>()
    lengths.set(value.length, held.add(value))
  }
  for (let from = 0; from < searched.length; from++) {
    const lengths = byStart.get(searched.slice(from, from + 3))
    if (lengths === undefined) continue
    const joinsBefore =
      isWordChar(text.charAt(from - 1)) && isWordChar(text.charAt(from))
    if (joinsBefore) continue
    for (const [length, held] of lengths) {
      const to = from + length
      const joinsAfter =
        isWordChar(text.charAt(to)) && isWordChar(text.charAt(to - 1))
      if (!joinsAfter && held.has(searched.slice(from, to)))
        again.push({ from, to })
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

/** Whether a folded text holds a password someone wrote down. */
export function saysPassword(text: string): boolean {
  return secretsSaid(text).some(
    ({ said, value }) => PASSWORD_SAID.test(said) && !NOT_A_PASSWORD.test(value)
  )
}

const SECRETS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]{3,40}-----[\s\S]{0,8000}?(?:-----END [A-Z ]{3,40}-----|$)/g,
  /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abprs]|AKIA|AIza|eyJ)[-_A-Za-z0-9.]{12,}/g,
  /\b\d{3}-\d{2}-\d{4}\b/g,
]

/** A stretch that a pattern matches, for each pattern. */
export const spansOfAll = (text: string, patterns: readonly RegExp[]): Span[] =>
  patterns.flatMap((pattern) =>
    [...text.matchAll(pattern)].map((match) => ({
      from: match.index,
      to: match.index + match[0].length,
    }))
  )

/**
 * Every password, code and key in a folded text, each once and whole. `under` is the title the text
 * stands under, `parts` its sentences, and `plain` the amounts and dates in it: beside the word
 * "code" one of those is just that, and no part of it is the code.
 */
export function findSecrets(
  text: string,
  under: string,
  parts: readonly { at: number; text: string }[],
  plain: readonly Span[]
): Span[] {
  const secrets: Span[] = [
    ...secretsSaid(text),
    ...signInLinks(text),
    ...signInsInLinks(text),
    ...spansOfAll(text, SECRETS),
  ]
  const titled = SECRET_WORD.test(under)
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
      const start = part.at + match.index
      // The dot after a code of digits ends the sentence.
      const to = start + match[0].length - (/^\d+\.$/.test(match[0]) ? 1 : 0)
      const figure = plain.find((one) => start >= one.from && start < one.to)
      // What runs on past the figure is not a part of it.
      const from = figure === undefined ? start : figure.to
      if (/[\p{L}\p{N}]/u.test(text.slice(from, to))) secrets.push({ from, to })
    }
  })
  return wholeSecrets(text, secrets)
}

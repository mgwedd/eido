import { answered, readConversation } from "./mask-conversation"
import type { Conversation, Line, SaysOf } from "./mask-conversation"
import {
  CODE_NAME,
  PASSWORD_NAME,
  SAID_AFTER_NAME,
  SAID_BEFORE_NAME,
  SAID_SPACED,
  SAID_UNSPACED,
  aboutPassword,
  unspacedLength,
} from "./mask-languages"
import {
  BARE_LINK,
  MONTH,
  foldText,
  latinLetters,
  placesOf,
  sentences,
} from "./mask-text"
import type { Span } from "./mask-text"
import {
  NAMES_CODE,
  NAMES_LOCK,
  askedFor,
  namedElsewhere,
  toldIn,
} from "./mask-told"
import type { Told } from "./mask-told"

export { askedFor, filedAs } from "./mask-told"

// Passwords, sign-in codes, keys and links that sign someone in (ADR 0023). They are found whatever
// the owner set. Every pattern here runs on text anyone can send, so none may backtrack without a
// bound: a gap is bounded, or no other gap stands beside it. The patterns here are for English; what
// other languages say is in mask-languages.ts.

const SECRET_WORD = new RegExp(
  `\\b(?:pass ?(?:word|code|phrase)|pwd?|pin|cvv|cvc|otp|(?<!\\b(?:zip|area|post|postal|country|dress|source|error) )codes?(?! (?:review|freeze|change|base)s?\\b)|log(?:ging|ged)?[- ]?in|sign(?:ing|ed)?[- ]?in|one[- ]time|2fa|verif\\w{1,12}|token|secret|api key|(?:recovery|seed) (?:key|phrase|words?)|combination|lock ?box|door code|gate code)\\b|${PASSWORD_NAME}|${CODE_NAME}`,
  "iu"
)
/** The ones a year beside them can be a code of: "gate code 2024", but not "sign in for 2024". */
const CODE_WORD = new RegExp(
  `\\b(?:pass ?(?:word|code|phrase)|pwd?|pin|cvv|cvc|otp|codes?|one[- ]time|2fa|verif\\w{1,12}|token|secret|combination|lock ?box)\\b|${PASSWORD_NAME}|${CODE_NAME}`,
  "iu"
)
const YEAR = /^20[1-4]\d\.?$/u
/** The word before a year that is only that: "the 2025 transcript". */
const BEFORE_YEAR =
  /\b(?:in|for|of|the|since|from|by|until|during|before|after) $/iu
/** A value a secret word points at: digits, spaced or not, or a word with a digit in it. */
const SECRET_VALUE =
  /(?<![\p{L}\p{N}])(?=[^\s]{0,40}\d)[^\s,;()"]{4,400}|\b\d(?:[ -]?\d){3,11}\b/gu
// Beside a letter of another script a word still stands alone, so \b counts too.
const ALONE = "(?:(?<![\\p{L}\\p{N}])|\\b)"
const ENDS = "(?:(?![\\p{L}\\p{N}])|\\b)"
/** "password", also at the end of a longer name such as "DB_PASSWORD" or "userPassword". */
const PASS_NAME = `(?:pass ?(?:word|code|phrase)s?|passwd|${ALONE}(?:pwd|pw))`
const PHRASE_NAME = `${ALONE}(?:recovery|seed) (?:key|phrase|words?)`
const KEY_NAME = `${ALONE}(?:pin|cvv2?|cvc2?|secret|token|(?:api|access|wi-?fi|network|security)[ _-]?key)`
/** What stands between a password's name and the password. */
const SIGN = `(?:\\s*(?:(?:is|are|was)(?![\\p{L}\\p{N}])|[-=]{1,3}>|[:=|\\u2013\\u2014\\u2192\\u21D2\\u279C-])|['\\u2019]s(?=\\s)|(?:\\s+|(?<=\\s))(?:(?:will|should) be|(?:(?:is|was|has been|got) )?(?:set|reset|changed|updated) to)(?=\\s))`
const saidIs = (names: string, before: string): RegExp =>
  new RegExp(
    `(?:${names})${ENDS}[*_"'\`]{0,3}(?:\\s+(?:${before})\\s+(?=\\S)[^\\n:=]{0,40}?)?${SIGN}{1,20}\\s*(?:(?:still|now|just|currently)\\s+)?(?=\\S)`,
    "giu"
  )
const SAID_IS = saidIs(
  `${PASS_NAME}|${PHRASE_NAME}|${KEY_NAME}`,
  "for|to|you|i|we|that"
)
/** "The password on the router is x." */
const SAID_WHERE = saidIs(PASS_NAME, "on|at|in|of")
/** "pass: x" and "pw = x": too short a word to trust without the sign after it. */
const NO_PASSWORD_PASS =
  "(?<!\\b(?:boarding|mountain|season|train|bus|day|ski)[ \\t])"
const SAID_SHORT = new RegExp(
  `${ALONE}${NO_PASSWORD_PASS}(?:pass|pw)\\s*[:=]\\s*(?=\\S)`,
  "giu"
)
/** "wifi pass is x": a pass is as often a ticket or a road, so what it is for has to be said. */
const SAID_PASS =
  /\b(?:wi-?fi|wlan|login|net(?:work)?|router|admin|root|account|e-?mail|netflix|hulu|spotify|app|site|web|door|gate|alarm|pc|laptop|computer|phone|server)[ \t]{1,3}pass(?:es)?[ \t]{1,3}(?:is|are|was)[ \t]{1,3}(?:(?:still|now|just)[ \t]{1,3})?(?=\S)/giu
/** "my password (sunflower)" */
const SAID_BRACKETS = new RegExp(
  `(?:${PASS_NAME}|${PHRASE_NAME}|${PASSWORD_NAME})[ \\t]{0,3}\\((?!(?:wi-?fi|guests?|home|work|office|router|e-?mail|new|old|optional|required|again|if|see|same|at|min|minimum|max|not|no|the|for|or|and|e\\.g|i\\.e|opcional|optionnel|facoltativ[ao]|valgfri\\p{L}?)\\b)([^()\\n]{3,80})\\)`,
  "giu"
)
/** "username dana password x": said with no sign at all, next to who it is for. */
const SAID_BESIDE =
  /\b(?:user(?:name)?|login|email)[ \t]{1,20}(?!(?:the|your|you|my|me|our|us|a|an|and|or|for|with|this|that|his|her|their|them)\b)\S{1,80}[ \t]{1,20}(?:and[ \t]{1,20})?pass(?:word|code)?[ \t]{1,20}(?=\S)/giu
/** "What's the password? It's x." */
const SAID_ASKED =
  /pass(?:word|code|phrase)[^\n.?]{0,30}\?\s{1,5}it(?:['\u2019]s| is)\s{1,5}(?=\S{2,80}(?:[.,;!?)](?:\s|$)|[ \t]{0,3}(?:\n|$)))/giu
/** "I changed the password to x", but not "reset your password to continue". */
const SAID_SET =
  /\b(?:chang|set|reset|updat)\p{L}{0,4} (?:[\p{L}-]{1,20} ){0,4}pass(?:word|code|phrase) to\s{1,5}(?!(?:continue|log|sign|get|gain|regain|access|use|start|proceed|keep|make|avoid|protect|be|something|one|a|an|the|your|my|our)\b)(?=\S)/giu
/** "wifi Orchard, password x." in a list of what to know. */
const SAID_LISTED =
  /[,;(][ \t]{0,5}(?:and[ \t]{1,5})?pass(?:word|code)[ \t]{1,5}(?:\([^()\n]{1,20}\)[ \t]{1,5})?(?=\S{3,80}?[ \t]{0,5}(?:[.,;)\n]|$))/giu
/** "temp password VelvetOrchard2": a word that looks made up, with no sign before it. */
const SAID_BARE =
  /(?:[Pp]ass(?:word|code|phrase)|PASSWORD|[Pp]asswd|\b[Pp]wd|\b[Pp][Ww]|\bPIN|\bpin|\b[Cc][Vv][CcVv]2?)[ \t]{1,20}(?:\([^()\n]{1,20}\)[ \t]{1,5})?(?=\S)/gu
/** What stands after these is the secret whole, spaces and all. */
const SECRET_REST: readonly RegExp[] = [
  new RegExp(
    `(?:(?:${PASS_NAME}|${PHRASE_NAME})${ENDS}|${PASSWORD_NAME})[^\\n:=]{0,40}[:=][ \\t]*([^\\n]{3,300})`,
    "giu"
  ),
  new RegExp(
    `${ALONE}${NO_PASSWORD_PASS}pass[ \\t]*[:=][ \\t]*([^\\n]{3,300})`,
    "giu"
  ),
  /(?:pass ?(?:word|code|phrase)|\bpwd|\bpin)\b[^\n"\u201C]{0,40}["\u201C]([^"\u201D\n]{3,80})/giu,
  new RegExp(
    `${PASSWORD_NAME}[^\\n"\u201C\u201E\u00AB\u300C\u300E]{0,40}["\u201C\u201E\u00AB\u300C\u300E]([^"\u201C\u201D\u00BB\u300D\u300F\\n]{3,80})`,
    "giu"
  ),
  /(?:pass ?(?:word|code|phrase)|\bpwd|\bpin)\b[^\n'\u2018]{0,20}\s['\u2018]([^'\u2019\n]{3,80})['\u2019]/giu,
  // A code of letters alone, which only its capitals tell from a word.
  /\b[Cc](?:ode|ODE)s?\b[ \t]*(?:is|are|was|came|:|=|-)+\s*([A-Z0-9][A-Z0-9-]{3,30})\b/gu,
  // A line that says only what it is, with the password alone on the next one.
  new RegExp(
    `(?:^|\\n)[ \\t]{0,8}(?:[\\p{L}\\p{N}-]{1,20} ){0,3}(?:pass ?(?:word|code|phrase)s?|${PASSWORD_NAME})[ \\t]{0,8}\\n[ \\t]{0,8}(\\S{3,80})[ \\t]{0,8}(?=\\n|$)`,
    "giu"
  ),
  // The words of a recovery phrase, in a row on the next line, or one to a line.
  /\b(?:recovery|seed) (?:phrase|words?)\b[^\n]{0,20}\n[ \t]{0,8}((?:\p{Ll}{2,20}[ ,]{1,2}){3,30}\p{Ll}{2,20})/giu,
  /\b(?:recovery|seed) (?:phrase|words?)\b[^\n]{0,60}\n((?:[ \t]{0,8}(?:\d{1,2}[.):]?[ \t]{1,5})?[\p{L}\p{N}]{2,20}[ \t]{0,8}(?:\n|$)){2,30})/giu,
]
/** "x is my wifi password", "use x as the password". */
const SAID_BEFORE: readonly RegExp[] = [
  /(?<!\S)(?!(?:this|that|it|what|here|which|where|one|below|there|who|mine|yours)\b)(\S{3,80}) is (?:my|the|our|your) (?:[\p{L}-]{1,20} ){0,3}pass(?:word|code|phrase)\b/giu,
  /\buse (?!(?:this|that|it|one|something|these|those)\b)(\S{3,80}) as (?:my|the|our|your|a) (?:[\p{L}-]{1,20} ){0,3}pass(?:word|code|phrase)\b/giu,
]
/** Looks made up: a digit, a sign, or a capital inside the word. */
const MADE_UP = /\d|\p{Ll}\p{Lu}|[!@#$%^&*_+=]\S/u
/** Whether a piece of a text reads as a password or a code by itself, with no word before it. */
export const looksSecret = (text: string): boolean =>
  text.search(SECRET_VALUE) !== -1 ||
  text.split(/\s+/u).some((word) => word.length > 3 && MADE_UP.test(word))

/** A made-up word and the words that belong to it, up to one that a sentence goes on with. */
const MADE_UP_RUN =
  /^\S+(?:(?<![.,;:!?)])[ \t](?!(?:and|or|but|for|so|if|ok|okay|please|thanks|then|when|because|on|in|at|to|until|which|that|now|you|we|i|it|is|was|the|a|by|from|with|today|tonight|tomorrow|here|there|still|again)\b|[-\u2013\u2014(|])\S+){0,6}/iu
/** A password of plain words can be of any length, so it runs to the end of what is said. */
const CLAUSE =
  /^(?:(?![.,;:!?)]+(?:\s|$)|\s{1,20}\|)[^\n]){1,200}(?:, \p{Ll}{2,20}(?=[.,\n]|$)){0,24}/u
const PASS_WORD = new RegExp(`${PASS_NAME}|pass|${PASSWORD_NAME}`, "iu")
const PHRASE_WORD = new RegExp(`pass ?phrase|${PHRASE_NAME}`, "iu")
const QUOTES: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  "\u201C": "\u201D",
  "\u201E": "\u201C",
  "\u2018": "\u2019",
  "`": "`",
  "\u00AB": "\u00BB",
  "\u300C": "\u300D",
  "\u300E": "\u300F",
}
/**
 * What is said about a password, not a password: "the password is wrong". At a sentence's end, or
 * with a word after it that no password goes on with. After a sign such as ":" it is the password.
 */
const ABOUT_SECRET =
  /^(?:(?:the same|not (?:right|correct|working|valid|safe)|wrong|right|correct|incorrect|invalid|expired|required|needed|missing|different|safe|secure|weak|strong|reset|changed|gone|stored|saved|hidden|sent|kept|encrypted)(?:(?=\s{0,20}(?:[.,;:!?)]{1,20}(?:\s|$)|\n|$))|\s(?:to|by|for|in|on|at|with|every|when|before|after|until|from|again)(?=[\s.,;:!?)]|$))|the same as(?=\s)|(?:working|something|somewhere|what|whatever|never|about)(?=[.,;:!?)]{0,20}(?:$|\s{1,20}(?:$|(?:i|you|we|they|he|she|it|the|a|an|that|this|to|is|was|be|been|sent|shared|stored|shown|given|asked|else|like|and|but|or|as|again|now|yesterday|today)\b))))/iu
/** The sign before a value says that it is one, whatever the word is. */
const SAID_WITH_SIGN = /[:=|>\u2192\u21D2\u279C]\s*$/u

const PASSWORD_WORD = new RegExp(
  `\\b(?:pass ?(?:word|code|phrase)s?|passwd|pwd|pin|(?:recovery|seed) (?:key|phrase|words?)|log[- ]?in|combination)\\b|${PASSWORD_NAME}`,
  "iu"
)
/** A line that asks for a password: "What's the wifi password?", "can you send me the wifi pass" */
const ASKED_FOR = new RegExp(
  `${PASS_NAME}${ENDS}|${ALONE}(?:wi-?fi|login|netflix)[ \\t]{1,3}pass${ENDS}|${ALONE}(?:wi-?fi|network) key${ENDS}|${PASSWORD_NAME}`,
  "iu"
)
const ASKS =
  /\?|\b(?:what['\u2019]?s?|which|remind me|tell me|send me|give me|text me|need|have|got|know)\b/iu
const PASSWORD_NAMED = new RegExp(PASSWORD_NAME, "iu")
/** Names a password or a code at its end. */
const NAMED_LAST = new RegExp(
  `(?:${ASKED_FOR.source}|\\b(?:pin|codes?|combination)\\b|${CODE_NAME})(?:[ \\t]{1,3}(?:pls|plz|please|thanks|thx))?[\\s.:!)\\p{Extended_Pictographic}\\ufe0f-]{0,10}$`,
  "iu"
)
/** The longest line that asks for one with no word of a question. */
const MOST_ASKED = 40
const saysOf: SaysOf = {
  password: (line) => ASKED_FOR.test(line),
  either: (line) => ASKED_FOR.test(line) || SECRET_WORD.test(line),
  atEnd: (line) => NAMED_LAST.test(line),
  asks: (line) =>
    ASKED_FOR.test(line)
      ? ASKS.test(line) ||
        // Other languages have their own such words.
        (line.length <= MOST_ASKED &&
          PASSWORD_NAMED.test(line) &&
          !NAMED_LAST.test(line) &&
          secretsSaid(line).length === 0)
      : line.trimEnd().endsWith("?") && SECRET_WORD.test(line),
  figures: ({ start, text }) =>
    figuresIn({ start: 0, text }, plainIn(text), true).map((span) => ({
      start: start + span.start,
      end: start + span.end,
    })),
}
/** A name in front of a line that says what the line holds, and not who said it. */
const LABEL_MEANS = new RegExp(
  `${SECRET_WORD.source}|${PASS_NAME}|${KEY_NAME}|${ALONE}pass${ENDS}|${NAMES_LOCK}`,
  "iu"
)

const ENDS_WITH_WORD = new RegExp(`(?:${PASSWORD_WORD.source})$`, "iu")

/** What mail about a password says of it ("your password was changed") without giving one. */
const NOT_A_PASSWORD =
  /^(?:about|again|also|already|always|an|any|being|changed|correct|created|due|encrypted|expired|expiring|for|going|hidden|incorrect|invalid|just|kept|long|lost|missing|needed|never|no|not|now|ok|okay|only|out|please|private|protected|recently|removed|required|reset|safe|same|secret|secure|sent|set|still|stolen|stored|strong|successfully|temporary|that|the|too|unchanged|updated|used|valid|weak|what|wrong|your)[.!?]*$/iu
/** What it says of where one is: "the password is under the mat". No word to look for elsewhere. */
const PLAIN_WORD =
  /^(?:at|by|from|here|in|inside|on|taped|there|under|with|written|yes)[.!?]*$/iu

/** A word that answers a question about a password without giving one: "Is it safe?" "Yes." */
const PLAIN_ANSWER = /^(?:yes|no|nope|none|nobody|never|unknown)[.!]?$/iu

/**
 * An amount, a full date or a time beside the word "code" is just that: no part of it is one. "CAD
 * 482913" can be a code, so an amount without a sign takes a separator.
 */
const PLAIN_FIGURES: readonly RegExp[] = [
  /(?<!\p{L})[$\u20AC\u00A3\u00A5\u20B9]\s?-?\d[\d.,]{0,20}\d?(?:\s?(?:k|m|bn|million|billion|thousand))?\b/giu,
  /\b(?:usd|eur|gbp|cad|aud|us\$)\s?-?\d{1,3}(?:[.,]\d{1,3}){0,6}(?:\s?(?:k|m|bn|million|billion|thousand))?\b/giu,
  new RegExp(
    `\\b(?:${MONTH})\\.?\\s{1,20}\\d{1,2}(?:st|nd|rd|th)?,?\\s{1,20}\\d{4}\\b|\\b\\d{1,2}\\s{1,20}(?:${MONTH})\\s{1,20}\\d{4}\\b`,
    "giu"
  ),
  /\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g,
  /\b\d{1,2}:\d{2}\s?[ap]\.?m\b/giu,
  /(?<![\d:])(?:[01]?\d|2[0-3]):[0-5]\d(?![\d:])/g,
  // What an answer says it is from.
  /\[M\d{1,3}\]/g,
]

const KEYS: readonly RegExp[] = [
  /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abprs]|AKIA|AIza|eyJ)[-_A-Za-z0-9.]{12,}/g,
  /\b\d{3}-\d{2}-\d{4}\b/g,
  // The name and password in "https://dana:x@site.example".
  /(?<=:\/\/)[^\s/:@]{0,64}:[^\s@]{1,200}(?:@[^\s/@]{1,200})?(?=@)/gu,
  // The password of it by itself, to find it again elsewhere.
  /(?<=:\/\/[^\s/:@]{0,64}:)[^\s@]{1,200}(?:@[^\s/@]{1,200})?(?=@)/gu,
]

/** What stands where something was hidden. */
export const HIDDEN = "[hidden]"
const HIDDEN_BEFORE = /^\[hidden\](?=[\s.,;:!?)]|$)/u

type Said = Told

/** How much of `rest`, which starts with `word`, is the password that `said` points at. */
function secretLength(said: string, rest: string, word: string): number {
  const close = QUOTES[rest.charAt(0)]
  const quoted = close === undefined ? -1 : rest.indexOf(close, 1)
  if (quoted > 1) {
    // What is stuck to the closing quote belongs to it.
    const [stuck = ""] = /^[^\s.,;:!?)}\]]*/u.exec(rest.slice(quoted + 1)) ?? []
    return quoted + 1 + stuck.length
  }
  if (PHRASE_WORD.test(said))
    return (rest.split("\n", 1)[0] ?? "").trimEnd().length
  const run = PASS_WORD.test(said) && !MADE_UP.test(word) ? CLAUSE : MADE_UP_RUN
  const length = run.exec(rest)?.[0].trimEnd().length ?? 0
  // A dot can stand inside the password: "Mr. Lantern".
  return length < 3 ? word.length : length
}

/** Every password someone wrote down as one, whole: a quoted one to its closing quote. */
function secretsSaid(text: string): Said[] {
  const said = [
    SAID_IS,
    SAID_WHERE,
    SAID_SHORT,
    SAID_PASS,
    SAID_SET,
    SAID_ASKED,
    SAID_BESIDE,
    SAID_LISTED,
    SAID_BARE,
    ...SAID_SPACED,
    SAID_UNSPACED,
    SAID_AFTER_NAME,
  ].flatMap((pattern) =>
    [...text.matchAll(pattern)].flatMap(({ 0: match, index }): Said[] => {
      const start = index + match.length
      const rest = text.slice(start, start + 300)
      const [word = ""] = /^\S+/u.exec(rest) ?? []
      const spaced = pattern !== SAID_UNSPACED
      // Only what another language says: "plus" and "encore" can start a password in English.
      const translated =
        pattern === SAID_AFTER_NAME || SAID_SPACED.includes(pattern)
      if (
        ((pattern === SAID_BARE || pattern === SAID_AFTER_NAME) &&
          !MADE_UP.test(word)) ||
        (!SAID_WITH_SIGN.test(match) &&
          (ABOUT_SECRET.test(rest) || (translated && aboutPassword(rest)))) ||
        ((pattern === SAID_BESIDE || pattern === SAID_LISTED) &&
          NOT_A_PASSWORD.test(word))
      )
        return []
      const length =
        spaced || QUOTES[rest.charAt(0)] !== undefined
          ? secretLength(match, rest, word)
          : unspacedLength(rest)
      // Two characters are a word in Chinese.
      return length < (spaced ? 3 : 2)
        ? []
        : [{ start, end: start + length, said: match, value: word }]
    })
  )
  const before = [...SAID_BEFORE, SAID_BEFORE_NAME]
  const whole = [...SECRET_REST, SAID_BRACKETS, ...before].flatMap((pattern) =>
    [...text.matchAll(pattern)].map(({ 0: match, 1: value = "", index }) => {
      const start =
        index +
        (before.includes(pattern)
          ? match.indexOf(value)
          : match.lastIndexOf(value))
      return { start, end: start + value.length, said: match, value }
    })
  )
  return said.concat(whole)
}

/**
 * Every password a text tells, in one way or another. One that was hidden before is none, and what
 * follows it is not a part of it.
 */
const tellings = (text: string, under: string): Said[] =>
  [...secretsSaid(text), ...toldIn(text, under)].filter(
    ({ start, end }) => !HIDDEN_BEFORE.test(text.slice(start, end))
  )

/** Keys in their own lines, each to its last line, or to the end of the text without one. */
function keyBlocks(text: string): Span[] {
  const blocks: Span[] = []
  const ends = /-----END [A-Z ]{3,40}-----/g
  for (const { index } of text.matchAll(/-----BEGIN [A-Z ]{3,40}-----/g)) {
    if (index < (blocks.at(-1)?.end ?? 0)) continue
    ends.lastIndex = index
    const last = ends.exec(text)
    blocks.push({
      start: index,
      end: last === null ? text.length : last.index + last[0].length,
    })
  }
  return blocks
}

/** Links to a page of something, which is opened by an account and not by its long id. */
const PAGE_LINK =
  /^(?:https?:\/\/)?(?:(?:docs|drive|calendar|maps)\.google\.com|www\.google\.com\/(?:maps|search|travel|calendar)|maps\.app\.goo\.gl|claude\.ai|(?:gist\.)?github\.com|(?:www\.)?notion\.(?:so|com)|[a-z0-9-]{1,63}\.slack\.com\/archives|linear\.app|(?:www\.)?figma\.com|[a-z0-9-]{1,63}\.atlassian\.net|(?:www\.)?youtube\.com(?!\/redirect)|youtu\.be)[/?]/iu
/** What a link that signs someone in says of itself, also on one of those sites. */
const SIGNS_IN =
  /(?<![a-z])(?:sign[-_]?(?:in|on)(?!g)|log[-_]?(?:in|on)|reset|join\/)|verif|magic|passw|token(?!iz)|invit|activat|confirm|oauth|\/private-|^(?:https?:\/\/)?[^/]+\/(?:auth|sso)\/|[?&#;][\w-]{0,30}(?:code|key|sig|signature|secret|auth|pwd|ot[pc]|tok|tk|ticket|jwt|sid|session(?:[-_]?id)?)=/iu

/** The part of such a link before one that is too short to tell by itself. */
const SIGN_IN_PART =
  /^(?:reset|log-?in|sign-?in|signin|magic|verify|confirm|activate|auth|token|password)[\w-]{0,20}$/iu

const LINK = /\bhttps?:\/\/[^\s<>"']+/giu
/** Every link in a text, with "https://" or without. */
const linksIn = (text: string): Span[] =>
  [LINK, BARE_LINK].flatMap((pattern) => placesOf(text, pattern))
const isPageLink = (link: string): boolean =>
  PAGE_LINK.test(link) && !SIGNS_IN.test(link) && !link.includes("|")

/** "best-french-door-fridges-of-2026" is the title of a page, not a random part. */
function isPageTitle(run: string): boolean {
  const pieces = run.split("-")
  const others = pieces.filter((one) => !/^\p{Lu}?\p{Ll}{2,20}$/u.test(one))
  return (
    pieces.length > 2 &&
    others.length * 2 <= pieces.length &&
    others.every((one) => /^(?:\d{0,6}|[\p{L}\d]{1,3})$/u.test(one))
  )
}

/** Whether a part of a link is random: long, or short after one that says what it is for. */
const isRandomPart = (link: string, part: string, before: string): boolean =>
  /\d/u.test(part) &&
  ((part.match(/[\w-]{16,}/gu) ?? []).some(
    (run) => SIGNS_IN.test(link) || !isPageTitle(run)
  ) ||
    (/^(?=.{0,80}\p{L})[\w-]{6,}$/u.test(part) && SIGN_IN_PART.test(before)))

/** Links with a random part, which sign someone in or reset something. */
const signInLinks = (text: string): Span[] =>
  linksIn(text).filter(({ start, end }) => {
    // The dot after a link ends the sentence.
    const link = text.slice(start, end).replace(/[.,;:!?)]{1,5}$/u, "")
    return (
      !isPageLink(link) &&
      link
        .split(/[/?&=]/u)
        .some((part, index, parts) =>
          isRandomPart(link, part, parts[index - 1] ?? "")
        )
    )
  })

/** Where a text holds an amount, a date, a time or the address of a page. */
function plainIn(text: string): Uint8Array {
  const plain = new Uint8Array(text.length)
  for (const pattern of PLAIN_FIGURES)
    for (const { start, end } of placesOf(text, pattern))
      plain.fill(1, start, end)
  for (const { start, end } of linksIn(text))
    if (isPageLink(text.slice(start, end))) plain.fill(1, start, end)
  return plain
}

/**
 * The values of a part of a text that a secret word can point at, `plain` being that of the whole.
 * Beside a word for a code, a year can be one.
 */
const figuresIn = (
  part: Pick<Line, "start" | "text">,
  plain: Uint8Array,
  coded: boolean
): Span[] =>
  [...part.text.matchAll(SECRET_VALUE)].flatMap(
    ({ 0: match, index }): Span[] => {
      if (
        !coded &&
        YEAR.test(match) &&
        BEFORE_YEAR.test(part.text.slice(Math.max(0, index - 8), index))
      )
        return []
      const start = part.start + index
      // The dot after a code of digits ends the sentence.
      const value = /^\d+\.$/.test(match) ? match.slice(0, -1) : match
      return plain[start] === 1 &&
        // What runs on past a figure is not a part of it.
        ![...value.matchAll(/[\p{L}\p{N}]/gu)].some(
          (sign) => plain[start + sign.index] === 0
        )
        ? []
        : [{ start, end: start + value.length }]
    }
  )

/** What stands under a title such as "Wifi password", or beside a word such as "code". */
function secretsBeside(text: string, under: string): Span[] {
  const found: Span[] = []
  const parts = sentences(text)
  // A word alone on its line is the password, and so is a row of plain words that is no sentence.
  // An event's text starts with its title, and "Reset bank password" is none.
  const above = new Set(
    under
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => ENDS_WITH_WORD.test(line))
  )
  const asked = /\?\s*$/u.test(under)
  if (PASSWORD_WORD.test(under))
    for (const { at, text: part } of parts)
      if (
        !above.has(part.trim()) &&
        /^\S{3,80}$|^[\p{Ll}\d-]{2,20}(?:[ ,]{1,2}[\p{Ll}\d-]{2,20}){1,29}$/u.test(
          part.trim()
        ) &&
        !(asked && PLAIN_ANSWER.test(part.trim()))
      )
        found.push({ start: at, end: at + part.trimEnd().length })

  const plain = plainIn(text)
  // A word in the address of a page says nothing of the numbers beside it.
  let words = text
  for (const { start, end } of linksIn(text))
    if (isPageLink(text.slice(start, end)))
      words = words.slice(0, start) + " ".repeat(end - start) + words.slice(end)
  const titled = SECRET_WORD.test(under)
  // The value often stands on the line after the word.
  let before = false
  const codedAbove = CODE_WORD.test(under)
  let coded = codedAbove
  for (const { at, text: part } of parts) {
    const here = SECRET_WORD.test(words.slice(at, at + part.length))
    const codedHere = codedAbove || CODE_WORD.test(part)
    if (titled || here || before)
      found.push(
        ...figuresIn({ start: at, text: part }, plain, coded || codedHere)
      )
    before = here
    coded = codedHere
  }
  return found
}

/** A word, or signs in a row. */
const RUNS = /[\p{L}\p{N}]+|[^\p{L}\p{N}\s]+/gu
const isWordChar = (char: string) => /[\p{L}\p{N}]/u.test(char)

/** A value without the signs around it. */
function bare(value: string): string {
  let from = 0
  let to = value.length
  while (from < to && !isWordChar(value.charAt(from))) from++
  while (to > from && !isWordChar(value.charAt(to - 1))) to--
  return value.slice(from, to)
}

/** Where a sentence goes on after a password: "is x for the cabin". */
const GOES_ON =
  /\s+(?:[-\u2013\u2014(|]|(?:and|or|but|for|so|if|please|thanks|then|when|because|on|in|at|to|until|which|that|now|you|we|i|it|is|was|the|a|by|from|with|today|tonight|tomorrow|here|there|still|again)(?![\p{L}\p{N}]))/iu

/** What can stand before one: "is simply x", "is all lowercase, x". */
const LEADS_UP =
  /^(?:(?:simply|actually|literally|probably|only|also|still|now|in fact|set as|going to be|written down as|(?:all )?(?:lower|upper)case|one word|the word)[,:]?\s{1,5}){1,4}/iu

/**
 * A password someone wrote down, whole and as it may stand elsewhere: its first word, what of that
 * comes after a name and "/", and what comes before the sentence goes on. Where it ends is a guess.
 */
function readings(text: string, whole: Span): Span[] {
  const lead =
    LEADS_UP.exec(text.slice(whole.start, whole.end))?.[0].length ?? 0
  const start = whole.start + lead
  const value = text.slice(start, whole.end)
  const [word = ""] = value.split(/\s/u, 1)
  const slash = word.lastIndexOf("/")
  const [clause = ""] = value.split(GOES_ON, 1)
  return [
    whole,
    { start, end: start + word.length },
    { start, end: start + clause.length },
    ...(slash === -1 || word.includes("://")
      ? []
      : [{ start: start + slash + 1, end: start + word.length }]),
  ]
}

/** A word with a digit in it, as a password has. One with fewer letters is a figure or a time. */
const CODED = /^(?=(?:[^\p{L}]{0,80}\p{L}){3})(?=[^\p{N}]{0,80}\p{N})\S{6,80}$/u

/** What was found, as values to look for elsewhere: too short or too plain a word is not one. */
const valuesOf = (text: string, found: readonly Span[]): string[] =>
  found
    .flatMap(({ start, end }) => {
      const value = text.slice(start, end)
      // The rest of it can be what somebody is called, which is no reason to look for less.
      const coded = value.split(/\s+/u).filter((word) => CODED.test(word))
      return [value, ...coded].flatMap((each) => [each, bare(each)])
    })
    .filter(
      (value) =>
        (value.length > 3 ||
          (value.length === 3 && !/^\p{L}+$/u.test(value))) &&
        !NOT_A_PASSWORD.test(value) &&
        !PLAIN_WORD.test(value)
    )

/** All that is known of an item: its title, its text, each with the title it stands under. */
export type MaskedItem = readonly { text: string; under?: string }[]

const itemValues = new WeakMap<MaskedItem, readonly string[]>()

/**
 * Every password an item gives away in any part of it. Only the text may say that a word in the
 * title is one, or the other way round, so each part of an item is masked with all of them.
 */
export function secretsOf(item: MaskedItem): readonly string[] {
  const known = itemValues.get(item)
  if (known !== undefined) return known
  const values = item
    .flatMap(({ text, under = "" }) =>
      // Folding can join a password to the word before it, so the text as given is read too.
      [...new Set([foldText(text), text])].map(latinLetters).flatMap((form) => {
        const read = readConversation(form, [], LABEL_MEANS)
        return valuesOf(
          read.text,
          secretsIn(read, latinLetters(foldText(under)))
        )
      })
    )
    .concat(
      namedElsewhere(item.map(({ text }) => latinLetters(foldText(text))))
    )
  const each = [...new Set(values.map((value) => foldText(value)))]
  itemValues.set(item, each)
  return each
}

/**
 * The same passwords wherever else the text has them, in any case, and those `given` by the rest of
 * its item. A value is looked for only where the rarest of its words stands, and only near what is
 * not found yet, since a text can hold thousands of passwords.
 */
function repeats(
  text: string,
  found: readonly Span[],
  given: readonly string[]
): Span[] {
  const values = new Set([...valuesOf(text, found), ...given])
  // Some letters change length in lower case, and places would shift, so those stay as they are.
  const lower = (value: string): string => {
    const all = value.toLowerCase()
    return all.length === value.length
      ? all
      : value.replace(/./gsu, (char) => {
          const one = char.toLowerCase()
          return one.length === char.length ? one : char
        })
  }
  const searched = lower(text)
  const open = new Uint8Array(text.length).fill(1)
  for (const { start, end } of found) open.fill(0, start, end)
  // How many characters before each place are not found yet.
  const openBefore = new Uint32Array(text.length + 1)
  open.forEach((one, at) => {
    openBefore[at + 1] = (openBefore[at] ?? 0) + one
  })
  const longest = [...values].reduce((a, b) => Math.max(a, b.length), 0)
  const places = new Map<string, number[]>()
  for (const { 0: run, index } of searched.matchAll(RUNS)) {
    const from = Math.max(0, index - longest)
    const to = Math.min(text.length, index + longest)
    if (openBefore[from] === openBefore[to]) continue
    const held = places.get(run)
    if (held === undefined) places.set(run, [index])
    else held.push(index)
  }
  const again: Span[] = []
  for (const said of values) {
    const value = lower(said)
    const worded = /[\p{L}\p{N}]/u.test(value)
    let rarest: { at: number; places: readonly number[] } | undefined
    for (const { 0: run, index } of value.matchAll(RUNS)) {
      if (worded && !isWordChar(run.charAt(0))) continue
      const held = places.get(run) ?? []
      if (rarest === undefined || held.length < rarest.places.length)
        rarest = { at: index, places: held }
    }
    let read = 0
    for (const place of rarest?.places ?? []) {
      const start = place - (rarest?.at ?? 0)
      const end = start + value.length
      if (start < read || !searched.startsWith(value, start)) continue
      const inWord =
        (isWordChar(text.charAt(start - 1)) && isWordChar(value.charAt(0))) ||
        (isWordChar(text.charAt(end)) &&
          isWordChar(value.charAt(value.length - 1)))
      if (inWord) continue
      again.push({ start, end })
      read = end
    }
  }
  return again
}

/**
 * Every secret a text gives away by itself, or under its title. They can overlap. The names in
 * front of the lines of a conversation are no part of what is said in them.
 */
const secretsIn = (
  { text, lines }: Pick<Conversation, "text" | "lines">,
  under: string
): Span[] =>
  [
    tellings(text, under).flatMap((said) => readings(text, said)),
    answered(lines, saysOf),
    signInLinks(text),
    keyBlocks(text),
    ...KEYS.map((pattern) => placesOf(text, pattern)),
    secretsBeside(text, under),
  ].flat()

/** The spans in order, those that overlap or touch as one. */
export function asOne(spans: readonly Span[]): Span[] {
  const out: Span[] = []
  for (const { start, end } of [...spans].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1)
    if (last !== undefined && start <= last.end)
      last.end = Math.max(last.end, end)
    else out.push({ start, end })
  }
  return out
}

/** A secret in a text. `again` for one that is told elsewhere and stands here once more. */
export type Secret = Span & { again?: true }

/**
 * Every secret in a folded text: what it tells itself, then where those words stand once more, and
 * those of `known`, the passwords the rest of its item gives away. They can overlap. `names` are the
 * people on it, who may stand in front of what they said.
 */
export function findSecrets(
  given: string,
  title: string,
  names: readonly string[],
  known: readonly string[] = []
): Secret[] {
  const read = readConversation(latinLetters(given), names, LABEL_MEANS)
  const { text, back, doubtful } = read
  const found = secretsIn(read, latinLetters(title))
  return [
    ...asOne([...found.flatMap(back), ...doubtful]),
    ...repeats(text, found, known.map(latinLetters))
      .flatMap(back)
      .map((span) => ({ ...span, again: true as const })),
  ]
}

const NAMED = new RegExp(
  `${SECRET_WORD.source}|${PASS_NAME}|(?:${KEY_NAME}|${ALONE}(?:private[ _-]?key|bearer))${ENDS}|${NAMES_CODE}`,
  "iu"
)

/**
 * Whether a text speaks of a password, a PIN, a code or a sign-in at all, given or only asked for,
 * in any language the finder knows. What gives one away can stand in another text, or in words the
 * finder does not know, so where a text must hold none this asks more than `findPrivate` does.
 */
export const mentionsSecret = (text: string): boolean =>
  [text, foldText(text)].some((form) =>
    NAMED.test(askedFor(latinLetters(form)))
  )

const PASSWORD_SAID = new RegExp(
  `\\b(?:pass(?: ?(?:word|code|phrase)s?|wd|(?= (?:is|are|was)\\b))|pwd?|recovery (?:key|phrase)|seed phrase)\\b|${PASSWORD_NAME}`,
  "iu"
)

/** "Password reset: click the button": hidden, as it may be one, but no reason for the advice. */
const ABOUT_PASSWORDS =
  /pass ?(?:word|code|phrase)s? (?:reset|policy|manager|rules|help|changes?|requirements)\b/iu

/** Whether another sentence starts before the value: "password was changed. Not you? Call: x". */
const isAside = (said: string, value: string): boolean =>
  sentences(said.slice(0, said.lastIndexOf(value)).replace(/\s+/gu, " ").trim())
    .length > 1

/**
 * Whether a text holds a password someone wrote down: what the password manager advice is shown
 * for. It answers yes or no and never hands the password on. A sign-in code that a site sent is
 * not one: it is gone in minutes. Nor is a link to set a new one, though it is hidden like one.
 */
export function holdsPassword(raw: string): boolean {
  return [...new Set([raw, foldText(raw)])]
    .map(latinLetters)
    .flatMap((text) => tellings(text, ""))
    .some(
      ({ said, value }) =>
        (PASSWORD_SAID.test(said) || PASSWORD_NAMED.test(said)) &&
        !NOT_A_PASSWORD.test(value) &&
        !ABOUT_PASSWORDS.test(said) &&
        !isAside(said, value) &&
        !/^(?:https?:|www\.)/iu.test(value)
    )
}

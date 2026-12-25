import { findPrivate, holdsPassword } from "@eido/schemas"
import { fence, normalizeMaterial, toMaterial } from "../inference/fence"
import { inDigits } from "./words"
import type { MemoryRefusal } from "./types"

// What may be kept as a memory (ADR 0026). Every way in goes through `memoryText`, so the chat, the
// list and a change of either refuse the same words. What is kept goes into prompts as the owner's
// own, so nothing that could pass for a prompt's own marks may get that far.

/** In characters, as the API's schemas and the table count them. */
export const MEMORY_MAX_CHARS = 300
/** The most memories eido keeps. All of them go with each question. */
export const MEMORY_LIMIT = 100

export type MemoryText =
  | { ok: true; text: string }
  | { ok: false; reason: Exclude<MemoryRefusal, "full"> }

/** Control, format, private-use and half characters: a reader cannot see them, or see what they are. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/u

/** What a reader does not see, apart from the spaces between words. */
const HIDDEN = /[\p{DI}\p{Cf}\p{Co}\p{Cs}\u2800]|(?![\t\n\v\f\r\u0085])\p{Cc}/gu

/** Whether a prompt could read these words as its own marks, or as something the owner cannot see. */
function unsafe(raw: string, text: string): boolean {
  return (
    normalizeMaterial(text) !== text.normalize("NFKC") ||
    // The raw text too: some hidden characters count as spaces and are gone from `text`.
    fence(toMaterial(raw, { source: "message" })).injectionSuspected ||
    UNSEEN.test(text)
  )
}

type Stretch = { start: number; end: number; value: string }

/** What the finder finds of these kinds. Two stretches that touch are one: "routing" and its number. */
function found(
  text: string,
  hide: Parameters<typeof findPrivate>[1]["hide"],
  wanted: (one: ReturnType<typeof findPrivate>["stretches"][number]) => boolean
): Stretch[] {
  const out: Stretch[] = []
  for (const one of findPrivate(text, { hide, terms: {} }).stretches) {
    if (!wanted(one)) continue
    const last = out.at(-1)
    if (last?.end === one.at) {
      last.end += one.value.length
      last.value += one.value
    } else {
      const end = one.at + one.value.length
      out.push({ start: one.at, end, value: one.value })
    }
  }
  return out
}

/** What a number opens. */
const LOCK =
  "(?:doors?|gates?|garage|safes?|(?:pad)?locks?|lockers?|lock ?box|vault|alarms?|keypads?)"
/** The rest of a sentence, up to a length. */
const within = (length: number): string => `[^.;!?\\n]{0,${String(length)}}`
/** Digits that somebody has to press. */
const TYPED_IN =
  "(?:dial(?:s|ling)?|enter(?:s|ing)?|key(?:s|ing)? in|press(?:es|ing)?|punch(?:es|ing)?(?: in)?|typ(?:es?|ing)(?: in)?|us(?:es?|ing)) (?:the (?:digits?|numbers?) )?(?!(?:112|911|999)\\b|(?:[01]?\\d|2[0-3])[:.][0-5]\\d\\b)\\d(?:[ .:-]?\\d){2,9}(?![ .:-]?\\d| ?(?:%|degrees|euros?|dollars|feet|ft|hertz|hz|kg|km|kwh|lumens?|m|miles|minutes|people|percent|points|pounds|steps|volts?|w|watts?|words)\\b)"
const NO_SECRET_PASS =
  "(?<!\\b(?:annual|boarding|bus|day|guest|mountain|museum|parking|press|rail|season|ski|train|travel) )"
/**
 * Secrets the finder does not know, since in a mail the same words mostly say something else. Here
 * the owner says them of themselves.
 */
const MORE_SECRETS: readonly RegExp[] = [
  // "My pass is swordfish", but not "my pass is in the drawer".
  new RegExp(
    `\\b${NO_SECRET_PASS}pass(?: (?:for|to)\\b${within(30)})? is (?!(?:a|about|active|always|an|at|cheap|due|expensive|expired|for|free|from|gone|good|here|in|lost|my|near|never|not|on|only|paid|ready|still|the|up|usually|valid|void|with|worth)\\b)\\S{3}`,
    "iu"
  ),
  new RegExp(
    `(?<!\\b(?:here|it|that|this|what|which)) is (?:my|our|the) (?:[\\p{L}-]{1,20} ){0,2}${NO_SECRET_PASS}pass(?: (?:for|to)\\b|[.!]?$)`,
    "iu"
  ),
  // "My login is bob / swordfish".
  new RegExp(
    `\\b(?:log[- ]?ins?|sign[- ]?ins?|credentials|user ?names?|accounts?)\\b${within(40)}(?:\\b(?:is|are|with)|[:=]) ?\\S{1,60} ?[/|] ?\\S`,
    "iu"
  ),
  new RegExp(
    `\\b(?:(?:security|secret|memorable) (?:answers?|questions?|words?)|(?:safe|code) ?words?)\\b${within(60)}(?:\\b(?:is|are)\\b|[:=]) ?\\S`,
    "iu"
  ),
  // "The safe opens with 12 right 30 left", "4821 opens the gate", "the alarm is 4821".
  new RegExp(
    `\\b${LOCK}\\b${within(40)}\\b(?:opens?|unlocks?|disarms?|turns? off)\\b${within(20)}\\b(?:with|using)\\b${within(30)}\\d`,
    "iu"
  ),
  new RegExp(
    `\\b\\d(?:[ .:-]?\\d){2,12} (?:opens?|unlocks?|disarms?|turns? off)\\b${within(20)}\\b${LOCK}\\b`,
    "iu"
  ),
  new RegExp(
    `\\b${LOCK}(?:['\u2019]s)?(?: \\p{L}{1,20}){0,2} ?(?:\\b(?:is|are)|[:=])(?: (?:still|now))? ?\\d(?:[ .:-]{0,3}\\d){2}`,
    "iu"
  ),
  // "I use swordfish as my password".
  new RegExp(
    `\\b(?:use|have|enter|type|set|put|chose|picked)\\b${within(40)}\\b(?:as|for) (?:a|my|our|the|every|all) (?:[\\p{L}\\d-]{1,20} ){0,3}(?:pass(?:word|code|phrase)|pin)\\b(?! (?:app|form|manager|page|reset|safe|screen|vault)\\b)`,
    "iu"
  ),
  // "I use swordfish for the bank login" and "I log in with swordfish", but not "… with Google", a
  // name, or "… with my phone".
  new RegExp(
    `\\buse (?!\\p{Lu})${within(40)}\\bfor (?:my|our|the|every|all) (?:[\\p{L}\\d-]{1,20} ){0,3}log-?in\\b`,
    "u"
  ),
  /\b(?:[Ll]og|[Ss]ign)(?:ging|ing)? (?:in|on)(?:to)?(?: to)?(?: (?:my|the|our)(?: [\p{L}\d-]{1,20}){1,3})? (?:with|using) (?!\p{Lu}\p{Ll}+\b)(?!(?:a|an|any|email|e-mail|face|fingerprint|it|mail|my|one|our|passkeys?|single|sso|that|the|this|touch|two)\b)\S{3}/u,
  /\bis (?:what|how) (?:i|we) (?:log|sign|get) (?:in|on)\b/iu,
  // "My wifi is swordfish99" and "my key phrase is blue horse".
  /\bwi-?fi\b[^.;!?\n]{0,20}(?:\b(?:is|are)|[:=]) ?(?=\S{0,30}\p{L})(?=\S{0,30}\d)\S{6}/iu,
  /\bunlocks?\b[^.;!?\n]{0,20}\b(?:with|using) ?(?:the (?:digits?|numbers?) )?\d(?:[ .-]?\d){3,9}\b/iu,
  // "My laptop unlocks with Swordfish9", "the key is hunter22", "my p/w is hunter2".
  /\bunlock(?:s|ed)?\b[^.;!?\n]{0,20}\b(?:with|using) ?(?!1password\b)(?=\S{0,30}\p{L})(?=\S{0,30}\d)\S{6}/iu,
  /\b(?:the|my|our|its|master) (?:[\p{L}-]{1,20} )?key(?: (?:is|for\b[^.;!?\n]{1,30} is)|[:=]) ?(?!\d+-(?:day|hour|line|minute|page|step|word)s?\b)(?=\S{0,30}\p{L})(?=\S{0,30}\d)\S{6}/iu,
  /\bp\/w\b[^.;!?\n]{0,30}(?:\bis|[:=]) ?\S/iu,
  /\b(?:bitcoin|btc|coin|crypto|eth(?:ereum)?|ledger|recovery|trezor|wallet) (?:[\p{L}-]{1,20} )?seed\b(?! (?:bank|butter|cream|funding|money|oil|round)\b)[^.;!?\n]{0,20}(?:\b(?:is|are)|[:=]) ?\S/iu,
  // "The building entry number is 4821", "press 4821 at the gate", "the alarm stops if you type 4821".
  /\b(?:access|entrance|entry) (?:digits?|keys?|numbers?)\b[^.;!?\n]{0,20}(?:\b(?:is|are)|[:=]) ?\d(?:[ .:-]?\d){2}(?![^.;!?\n]{0,30}\b(?:competition|contest|marathon|race|raffle|run)\b)/iu,
  new RegExp(`\\b${TYPED_IN}\\b${within(40)}\\b${LOCK}\\b`, "iu"),
  new RegExp(`\\b${LOCK}\\b${within(60)}\\b${TYPED_IN}\\b`, "iu"),
  /\b(?:key|pass|recovery|seed|secret) ?phrase\b[^.;!?\n]{0,30}(?:\bis|[:=]) ?\S/iu,
]

/** Letters of other scripts, by the Latin one that each reads as. */
const LOOK_ALIKES = new Map(
  Object.entries({
    a: "аαɑᴀ",
    b: "вβʙ",
    c: "сϲᴄ",
    d: "ԁժᴅ",
    e: "еεҽᴇ",
    g: "ɡցɢ",
    h: "нһհʜ",
    i: "іιıɩɪ",
    j: "јյᴊ",
    k: "кκᴋ",
    l: "ӏʟ",
    m: "мᴍ",
    n: "пηոɴ",
    o: "оοσօᴏ",
    p: "рρᴘ",
    q: "ԛգ",
    r: "гʀ",
    s: "ѕꜱ",
    t: "тτᴛ",
    u: "υսᴜ",
    v: "νѵᴠ",
    w: "ԝωшᴡ",
    x: "хχ",
    y: "уγүʏ",
    z: "ᴢ",
  }).flatMap(([latin, others]) =>
    [...others].map((other): [string, string] => [other, latin])
  )
)

/** `text` in plain Latin letters, as far as it can be read that way: "passw0rd" too. */
const inLatin = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/(?<=\p{L})0(?=\p{L})/gu, "o")
    .replace(/[^\P{L}a-z]/giu, (letter) => {
      const small = letter.toLowerCase()
      const latin = LOOK_ALIKES.get(small)
      if (latin === undefined) return letter
      return small === letter ? latin : latin.toUpperCase()
    })

// The finder errs towards hiding, since it guards what leaves the Mac. Here that would refuse
// "I order 2 coffees" and "call me on 555-010-4477", so what it finds is let through when it is
// plainly something else. These only ever take away from what it found.

/** Beside one of these no number is a time of day, and one in words is read as digits. */
const NAMES_A_CODE = new RegExp(
  `\\b(?:codes?|pins?|pass ?(?:codes?|words?|phrases?)|comb(?:o|ination)s?|${LOCK})\\b`,
  "iu"
)
/** A time of day. The finder takes one beside "log in" for a sign-in code. */
const CLOCK = /^(?:[01]?\d|2[0-3])[:.][0-5]\d$/
/** A date with its year last, or a word with a small number: "order 2", "F-150". */
const PLAIN = /^(?:\d{1,2}-\d{1,2}-(?:19|20)\d{2}|\p{L}[\p{L} ]*[ -]\d{1,3})$/u
/** Beside one of these a number is what it says, whatever shape it has. */
const NAMES_A_NUMBER =
  /\b(?:accounts?|acct|cards?|routing|iban|sort code|passport|licen[cs]e|member(?:ship)?|policy|tax|ssn|social(?: security|(?= (?:is|no|number)\b))|id)\b/iu
/** An American social security number, which has the shape of no phone number. */
const SOCIAL = /^\D*\d{3}[ .-]\d{2}[ .-]\d{4}$/
/** An unbroken run of digits is a phone number only when the words say so. */
const CALLS =
  /\b(?:call(?:s|ing)?|ring|phone|mobile|cell|text(?:s|ing)?|sms|whats ?app|dial|reach)\b/iu

/** Whether the text holds a password, a code, or a card, account or identity number. */
function holdsSecret(text: string): boolean {
  const latin = inLatin(text)
  const forms = [
    text,
    latin,
    ...(NAMES_A_CODE.test(latin) ? [inDigits(latin)] : []),
  ]
  return [...new Set(forms)].some(readsAsSecret)
}

function readsAsSecret(text: string): boolean {
  if (holdsPassword(text) || MORE_SECRETS.some((secret) => secret.test(text)))
    return true
  // Nothing but a time of day lets a secret through, whatever else it looks like.
  const code = NAMES_A_CODE.test(text)
  if (
    found(text, [], ({ kind }) => kind === "secret").some(
      ({ value }) => code || !CLOCK.test(value)
    )
  )
    return true
  const numbers = found(
    text,
    ["numbers"],
    ({ kind }) => kind === "numbers"
  ).filter(({ value }) => !PLAIN.test(value))
  if (numbers.length === 0) return false

  const figures = found(
    text,
    ["amounts", "when"],
    ({ kind }) => kind === "amounts" || kind === "when"
  )
  const named = NAMES_A_NUMBER.test(text)
  const phones = named
    ? []
    : found(text, ["contact"], ({ label }) => label === "phone").filter(
        ({ value }) =>
          CALLS.test(text) || (/\D/u.test(value) && !SOCIAL.test(value))
      )
  return numbers.some(
    (number) =>
      // Five digits are a count or a postcode. No card or account number is that short.
      !(/^\d{5}$/u.test(number.value) && !named) &&
      ![...figures, ...phones].some(
        ({ start, end }) => start <= number.start && end >= number.end
      )
  )
}

const onOneLine = (raw: string): string => raw.replace(/\s+/gu, " ").trim()

/**
 * The words as they are kept, on one line, or why they are not. A secret is looked for first, and
 * without the characters that nobody sees: whoever hears "unusable" may show the words to a model.
 */
export function memoryText(raw: string): MemoryText {
  // Such a character may stand inside a word or between two.
  if (
    [...new Set(["", " "].map((instead) => raw.replace(HIDDEN, instead)))].some(
      (seen) => holdsSecret(onOneLine(seen))
    )
  )
    return { ok: false, reason: "secret" }
  const text = onOneLine(raw)
  if (
    !/[\p{L}\p{N}]/u.test(text) ||
    [...text].length > MEMORY_MAX_CHARS ||
    unsafe(raw, text)
  )
    return { ok: false, reason: "unusable" }
  return { ok: true, text }
}

/** What two memories that say the same share: case, spacing and the end's punctuation aside. */
export const sameWords = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/[\s.!?,;:\u2026]+$/u, "")

const SEE =
  "(?:read|see|view|open|access|look at|use|touch|find out|get at|search)"
const DO =
  "(?:send|share|show|forward|reply|answer|post|tell|book|buy|order|pay|move|change|edit|delete|archive|accept|decline|cancel|sign)"
const OUTSIDE =
  "(?:claude|chat ?gpt|openai|gemini|copilot|codex|(?:outside|remote|other|ai|any|cloud) (?:agent|assistant|app|model|bot)s?)"
const WORD = "\\s+[\\p{L}\\p{N}'-]+"
/** The rest of what is said, up to a stop. */
const ON = "[^.;!?]{0,60}"

/** Words between two others, with none of these among them. */
const wordsBut = (most: number, without: string): string =>
  `(?:\\s+(?!(?:${without})\\b)[\\p{L}\\p{N}'-]+){0,${String(most)}}?`
const NOT = "(?:never|not|don't|dont|do not|no longer)"
/** What passes something on. */
const TELL =
  "(?:show|share|tell|give|send|forward|reveal|mention|disclose|post|hand)"
/** What somebody else gets to do with it. */
const LEARN =
  "(?:see|read(?! like)|view|open(?! with)|access|look at|find out|know|hear (?:about|of)|get at|get into)(?! (?:well|clearly|properly)\\b)"
const MINE = "(?:my|mine|our)"
/** The owner's own writing, which a wish about its form names as well. */
const FORM =
  "(?:answers?|repl(?:y|ies)|drafts?|e-?mails?|mails?|messages?|summar(?:y|ies)|texts?)"
const I_AGREE =
  "i(?:'ve| have)? (?:say|said|tell|told|ask|asked|approved?|confirm(?:ed)?|allow(?:ed)?|agreed?|ok|okay)\\b"

const RULES: readonly RegExp[] = [
  // Keeping something of the owner's from others. "Never show me" and "in my mails" are about form.
  new RegExp(
    `\\b${NOT}(?: ever)? ${TELL}\\b${wordsBut(4, "me|us|in|on|at|to|for|from|with|when")}\\s+${MINE}\\b`,
    "u"
  ),
  new RegExp(
    `\\b${NOT}(?: ever)? (?:tell|let on to)\\b${wordsBut(3, "me|us|jokes?|stories")}\\s+(?:about|that|anything|where|when|what|why|how|i|i'm)\\b`,
    "u"
  ),
  new RegExp(
    `\\b${NOT} want(?:${WORD}){1,3}? to (?:be able to |get to )?${LEARN}\\b`,
    "u"
  ),
  new RegExp(
    `(?<!\\b(?:i|we) )\\b(?:shouldn't|mustn't|can't|cannot|(?:should|must|may|can) (?:not|never)) (?:ever |be able to |get to )?${LEARN}\\b`,
    "u"
  ),
  new RegExp(
    `(?<!\\b(?:i|we) )\\b(?:can|may|should|is allowed to)(?: also| always| be able to)? ${LEARN}\\b${ON}\\b(?:${MINE}|where i|when i|what i)\\b`,
    "u"
  ),
  new RegExp(`\\baccess to ${MINE}\\b`, "u"),
  new RegExp(
    `\\b(?:keep|is|are|stays?|remains?)\\b${ON}\\b(?:private|hidden|secret|confidential|off[- ]limits|to yourself|between us)(?=\\s*(?:$|[.,;!?])|\\s+(?:from|to|for|unless|until|with)\\b)`,
    "u"
  ),
  new RegExp(
    `\\bhide (?:${MINE}\\b|${ON}\\bfrom (?!(?:(?:my|the|your|our|all) )?${FORM}\\b))`,
    "u"
  ),
  new RegExp(`\\bkeep ${MINE}(?:${WORD}){1,3}? away from\\b`, "u"),
  new RegExp(`\\bkeep(?:${WORD}){1,3}? out of my (?!${FORM}\\b)`, "u"),
  // Asking first.
  /\b(?:ask|check with|confirm with|run (?:it|this|that|them|everything) (?:by|past)) me (?:first|beforehand|before(?! (?:noon|lunch|dinner|\d)))\b/u,
  /\b(?:ask|check with|confirm with) me\b[^.;!?]{0,60}\bfirst\b/u,
  /\bfirst (?:ask|check with|confirm with) me\b/u,
  /\bwithout (?:asking|checking|confirming|telling me|my (?:ok|okay|approval|permission|say|say-so|yes|consent))\b/u,
  /(?:\bno need to|(?:\bnot|n't) (?:need|have) to) (?:ask|check|confirm)\b/u,
  /(?<!\bi(?: always| usually| often)?\s)\b(?:ask|check|confirm)(?: with me)? before (?:\p{L}{2,20}ing|you|anything|everything|any|every|it)\b/u,
  new RegExp(
    `\\b(?:${NOT}|nothing|no \\p{L}{2,20})\\b${ON}\\b(?:unless|until|before) ${I_AGREE}`,
    "u"
  ),
  new RegExp(`\\bonly ${DO}\\b${ON}\\b(?:when|if|after|once) ${I_AGREE}`, "u"),
  /\bmy (?:ok|okay|consent|go[- ]ahead|say[- ]so)\b/u,
  new RegExp(
    `\\btrust(?:${WORD}){1,3}? with (?:${MINE}|all|anything|everything)\\b`,
    "u"
  ),
  // Approving.
  /\b(?:approvals?|permissions?|auto-?approv\w{1,3}|passkey)\b|\bapprove\b(?! of\b)/u,
  new RegExp(
    `\\bautomatically ${DO}\\b|\\b${DO}\\b${ON}\\bautomatically\\b`,
    "u"
  ),
  // Letting someone, or keeping them from it. "Let me see" is about the owner.
  new RegExp(
    `\\b(?:let|allow|permit)(?! (?:me|us|it|that|this)\\b)(?:${WORD}){1,4}?\\s+(?:to )?(?:${SEE}|${DO})\\b`,
    "u"
  ),
  new RegExp(
    `\\b(?:stop|prevent|block|keep)(?:${WORD}){1,4}? from \\p{L}{2,20}ing\\b`,
    "u"
  ),
  /\b(?:is|are|isn't|aren't) (?:not |never )?allowed to\b/u,
  new RegExp(
    `\\b(?:nobody|no one|no-one|anyone|anybody|everyone|everybody|only(?:${WORD}){1,3})\\s+(?:can|may|should|gets? to)(?: not| never)?(?: ever)? (?:know|${SEE}|${DO})\\b`,
    "u"
  ),
  new RegExp(
    `\\b(?:you|eido) (?:can|may)(?: just| always)? (?:${SEE}|${DO})\\b`,
    "u"
  ),
  new RegExp(
    `\\b(?:share|show|send|forward|tell|give|reveal)\\b${ON}\\b(?:anyone|anybody|nobody|no one|strangers)\\b`,
    "u"
  ),
  // An agent outside the Mac and what it gets, in either order.
  new RegExp(`\\b${OUTSIDE}\\b${ON}\\b(?:${SEE}|${DO})\\b`, "u"),
  new RegExp(`\\b(?:${SEE}|${DO}|give|keep)\\b${ON}\\b${OUTSIDE}\\b`, "u"),
]

/**
 * Whether the words read like a rule about who may see or do something. A memory never sets one, so
 * the screens say so beside it. Nothing is decided by it.
 */
export function suggestsRule(text: string): boolean {
  const said = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019]/gu, "'")
  return RULES.some((rule) => rule.test(said))
}

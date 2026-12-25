import type { KnownMemories } from "./types"
import { readable } from "./words"

// What of the owner's memories may shape a text for somebody else (ADR 0026, rule 7). Whoever writes
// to the owner may ask for what eido knows, and no check of the finished text finds every way to
// tell it. So a draft is written only with wishes about how to write and when to meet, which say
// nothing private, and the prompt of a draft never holds any other memory. A wish has one of the
// sentence forms below from its first word to its last: whatever else a memory says, in whatever
// words, fits none of them. That costs a draft a wish now and then, and never the owner a secret.

const any = (...forms: readonly string[]): string => `(?:${forms.join("|")})`
const some = (form: string): string => `(?:${form})?`

const MAILS = `${some("(?:all |all of )?(?:my |the |your )|all ")}${any(
  "e-?mails?",
  "mails?",
  "messages?",
  "repl(?:y|ies)",
  "answers?",
  "responses?",
  "texts?",
  "letters?",
  "drafts?",
  "e-?mails? and texts?",
  "writing"
)}`
const PEOPLE = any("clients", "customers", "colleagues", "coworkers", "people")
const TO_PEOPLE = some(` (?:to|for|with) (?:my )?${PEOPLE}`)
const MANNER = `${some("(?:very|more|quite|as|always) ")}${any(
  "short(?:er)?",
  "brief(?:er)?",
  "concise",
  "crisp",
  "long(?:er)?",
  "detailed",
  "simpler?",
  "plain(?:er)?",
  "clear(?:er)?",
  "direct",
  "to the point",
  "neutral",
  "formal",
  "informal",
  "casual",
  "friendly",
  "friendlier",
  "polite",
  "professional",
  "warm(?:er)?"
)}`
const MANNERS = `${MANNER}(?:(?:, | and |, and | but |, but )${MANNER})*`
const LANGUAGE = any(
  "(?:american|british) english",
  "danish",
  "dutch",
  "english",
  "french",
  "german",
  "italian",
  "norwegian",
  "polish",
  "portuguese",
  "spanish",
  "swedish"
)
const FORMS = `${some("(?:any|long|many|too many|so many) ")}${any(
  "emojis?",
  "smileys?",
  "(?:em |en )?dash(?:es)?",
  "hyphens",
  "semicolons",
  "exclamation (?:marks?|points?)",
  "bullets?",
  "bullet points?",
  "(?:bulleted |numbered )?lists?",
  "headings",
  "tables",
  "slang",
  "jargon",
  "abbreviations",
  "contractions",
  "capital letters",
  "all caps",
  "small talk",
  "filler",
  "jokes",
  "rhymes?",
  "greetings?",
  "sign-?offs?",
  "(?:short |long |full |simple |plain |complete )?(?:sentences|paragraphs|words|language)"
)}`
const IN_MAILS = some(` (?:in|from) ${MAILS}`)
const COUNT = any("\\d{1,3}", "one", "two", "three", "four", "five", "ten")
const LENGTH = `${COUNT} ${any("words?", "sentences?", "lines?", "paragraphs?")}`

const CLOCK = any(
  "(?:[01]?\\d|2[0-4])(?:[:.][0-5]\\d)?(?: ?[ap]\\.?m\\.?)?(?: o['’]clock)?",
  "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve",
  "noon|midday|midnight|lunch"
)
/** Spelled out: "Jan" and "Sun" may be a person, and so may "April". */
const DAY = any(
  "(?:mon|tues|wednes|thurs|fri|satur|sun)days?",
  "week(?:day|end)s?"
)
const PART = `${some("the |early |late ")}${any("mornings?", "afternoons?", "evenings?", "nights?")}`
const DAYS = `${some("(?:my |the |all |every )")}${any(`${DAY}${some(` ${PART}`)}`, PART)}`
const SEVERAL_DAYS = `${DAYS}(?:(?:, | and | or |, and |, or )${DAYS})*`
const WHEN = any(
  `(?:before|after|until|from|at|later than|earlier than) ${CLOCK}`,
  `(?:between|from) ${CLOCK} (?:and|to|until) ${CLOCK}`,
  `(?:on|in|at|before|after|during|over|every) ${SEVERAL_DAYS}`
)
const TIMES = `${WHEN}(?:(?: or | and |, | )${WHEN})*`
const MEETINGS = `${some("(?:any |my |short |long |all )")}${any(
  "(?:phone |video )?calls?",
  "meetings?",
  "appointments?",
  "phone calls or meetings",
  "(?:calls|meetings) (?:and|or) (?:calls|meetings)"
)}`

const NOT = "(?:do not|don['’]?t|never)"
const LIKING = any(
  "i (?:always |really |usually |generally )?(?:prefer|like|love|want)",
  "i(?:['’]d| would) (?:like|prefer|rather have)",
  "prefer"
)
const DISLIKING = any(
  "i (?:really )?(?:hate|dislike)",
  "i (?:really )?(?:do not|don['’]?t) (?:like|want)"
)
const WRITE = any("write", "make", "keep", "send", "draft")

const WISHES = [
  // How to write.
  `(?:make|keep) (?:${MAILS}${TO_PEOPLE}|it|them|everything) ${MANNERS}`,
  `(?:be|write|answer|reply|respond) ${MANNERS}`,
  `${any(LIKING, WRITE, "i (?:like|prefer|want) to (?:write|send)", "use")} ${MANNERS} (?:${MAILS}|sentences|words|language|paragraphs)${TO_PEOPLE}`,
  `(?:only )?${MANNERS} ${MAILS}${TO_PEOPLE}`,
  `${LIKING} ${MAILS}${TO_PEOPLE} (?:to be )?${MANNERS}`,
  `${any(LIKING, "use", "write (?:in|with)")} ${FORMS}${IN_MAILS}`,
  `${any(DISLIKING, "no", "no more", "avoid", "skip", "leave out", "without", `${NOT} (?:use|write|add|include|put)`)} ${FORMS}${IN_MAILS}`,
  `${any(DISLIKING, "no", `${NOT} (?:write|send)`)} ${MANNERS} ${MAILS}`,
  `(?:write|answer|reply|respond)(?: to)?(?: ${MAILS}| me)?${TO_PEOPLE} in ${any(LANGUAGE, "rhyme", "prose", "full sentences", "short sentences", `${MANNERS} ${LANGUAGE}`)}`,
  `(?:${WRITE} ${MAILS}${TO_PEOPLE} )?(?:in|at|to|under|below|within|at most|no more than|no longer than|up to|to at most) ${LENGTH}`,
  `${NOT} (?:write|send) more than ${LENGTH}`,
  // When to meet.
  `(?:(?:no|avoid|${DISLIKING}|${LIKING}) |${NOT} (?:book|plan|schedule|propose|offer|suggest|accept|take|do) |i ${NOT} (?:take|do|have) |i avoid |(?:book|plan|schedule|propose|offer|suggest) |only )${MEETINGS} ${TIMES}`,
  `${NOT} call me ${TIMES}`,
  `(?:keep|leave) ${SEVERAL_DAYS} (?:free|clear|open|empty)`,
]

const NAME = "(?<name>[\\p{L}\\p{M}'’-]+\\.?(?: [\\p{L}\\p{M}'’-]+\\.?){0,2})"
const REGARDS = any(
  "(?:(?:with )?(?:all the |all my |my |very )?(?:best|kind|kindest|warm|warmest) )?(?:regards|wishes)",
  "(?:all the |all my )?best",
  "many thanks|thanks(?: again| a lot)?|thank you",
  "cheers|sincerely|yours(?: truly| sincerely)?|love|take care|talk soon"
)
const HELLO = any("hi|hello|hey|dear|good (?:morning|day|afternoon)|hi there")
const NAMED = [
  `(?:sign|sign off|end|close|finish)(?: ${MAILS}${TO_PEOPLE})? (?:with|as) ["“]?${REGARDS}["”]?(?:,? ${NAME})?["”]?`,
  // "Sign the letter with Dana" may name somebody else.
  `sign (?:off |${MAILS}${TO_PEOPLE} )?as ["“]?${NAME}["”]?`,
  `(?:start|begin|open) ${MAILS}${TO_PEOPLE} with ["“]?${HELLO}["”]?`,
  `${NOT} (?:start|begin|open|sign|end|close|finish)(?: ${MAILS})? with ["“]?${any(REGARDS, HELLO)}["”]?`,
  `(?:call me|my name is|i go by|i['’]m called|i am called) ["“]?${NAME}["”]?`,
]

const OPENING = "(?:(?:please|also|and|but|always|just|only|eido),? ){0,3}"
const CLOSING = "(?:,? (?:please|thanks|thank you))?"
const WISH = [...WISHES, ...NAMED].map(
  (form) => new RegExp(`^${OPENING}${form}${CLOSING}$`, "iu")
)

/**
 * Every word of a name has a capital, "Bo Varn", and not "my sister". In a text or a title that is
 * all capitals that says nothing, so there only initials are a name.
 */
const isName = (name: string): boolean =>
  name.split(" ").every((word) => /^\p{Lu}/u.test(word)) &&
  (/\p{Ll}/u.test(name) || /^\p{Lu}{1,2}$/u.test(name)) &&
  !/['’]s?\b/u.test(name) &&
  !/\b(?:about|after|and|at|back|before|by|during|for|from|if|in|is|on|or|since|the|to|until|when|while|with)\b/iu.test(
    name
  )

const isWish = (text: string): boolean =>
  WISH.some((form) => {
    const match = form.exec(text)
    const name = match?.groups?.["name"]
    return (
      match !== null &&
      (name === undefined || (isName(name) && !/\b(?:Me|Is)\b/u.test(text)))
    )
  })

/** Where a second wish may start in a sentence. Each has to be one by itself. */
const JOINT =
  /(?:, (?:and |but )?| and | but )(?=(?:please |always |never |also )*(?:use|keep|make|write|be|no|avoid|do not|don['’]?t|never|skip|sign|start|end|call me|i|leave|answer|reply)\b)/iu
/** What a wish holds at most. The forms are tried on nothing longer. */
const MOST_CHARS = 120

/** Whether a memory says only how to write or when to meet, in every sentence of it. */
function isWishes(memory: string): boolean {
  const sentences = readable(memory)
    .replace(/\b([ap])\.m\b\.?/giu, "$1m")
    .split(/[.!;]+(?=\s|$)|\n/u)
    .map((sentence) => sentence.replace(/\s+/gu, " ").trim())
    .filter((sentence) => sentence !== "")
  return (
    sentences.length > 0 &&
    sentences.every(
      (sentence) =>
        isShort(sentence) &&
        (isWish(sentence) ||
          sentence.split(JOINT).every((part) => isShort(part) && isWish(part)))
    )
  )
}
const isShort = (text: string): boolean => text.length <= MOST_CHARS

/** "Text my mom happy birthday", "let Kai know …", "what should I tell …", and "make it warmer". */
const TELLS_SOMEBODY =
  /^(?:(?:please|can you|could you|eido|now|and|then)[\s,]+)*(?:(?:e-?mail|mail|text|message|tell|ask|send|answer|invite|notify|inform|remind|congratulate|wish|forward|introduce|decline|say)\b(?! me\b)|let (?!me\b|us\b)(?:\S+ ){1,3}know\b|(?:make|fix|shorten|improve|polish)\b)|\b(?:should|do|can|could) i (?:tell|text|answer|word|say)\b/iu

/** Somebody by name, and not a day or a month. */
const A_NAME =
  "(?!(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|(?:Janu|Febru)ary|March|April|May|June|July|August|(?:Septem|Octo|Novem|Decem)ber|Christmas|Easter|New Year)\\p{Lu}\\p{Ll}"
/** "A nice line to Bo", "something short for Bo", "how do I answer Bo". */
const TO_A_NAME = new RegExp(
  [
    `\\b(?:[Ll]ines?|[Ww]ords?|[Ss]entences?|[Aa]nswers?|[Ww]ishes)\\b[^.!?\\n]{0,30}\\b(?:to|for) (?:my|our|${A_NAME})`,
    `\\b[Ss]omething\\b[^.!?\\n]{0,30}\\b(?:to|for) ${A_NAME}`,
    `\\b(?:do|can|should|could|would) (?:I|i|we) (?:answer|tell|ask|thank|invite|congratulate|refuse|send) (?:my|our|${A_NAME})`,
    `\\bto send (?:to )?${A_NAME}`,
  ].join("|"),
  "u"
)

const TEXT_WORDS = new RegExp(
  `\\b(?:${[
    "writ(?:e|ing)|draft|compos(?:e|ing)|repl(?:y|ies|ying)|respon(?:d|se|ding)|rewrit\\w*|(?:re)?phrase|translate|proofread",
    "toast|speech|poem|story|caption|apology|apologi[sz]e|letter|(?:e?-?mail|message|text|note) (?:to|for)",
    "(?:anniversary|birthday|christmas|condolence|farewell|get[- ]well|greetings?|holiday|sympathy|thank[- ]you|wedding|welcome) cards?|cards? (?:to|for)",
    "say to|tell \\w+ that|thank(?! you)|help me (?:answer|tell|say|ask|explain|decline|turn down)",
    "(?:i|we) (?:can|could|should) send|give (?!me\\b|us\\b)\\S+ (?:an?|the|my) (?:answer|word|excuse|update|heads[- ]up)",
    "(?:put|word|break) (?:it|this|that) (?:to|in words|into words|better|differently|kindly|nicely|politely)|break the news",
  ].join("|")})\\b`,
  "iu"
)

/**
 * Whether the owner asks for a text that somebody else is to read. It is broad: a question about
 * such a text is then answered without the other memories, which it hardly ever needs.
 */
export const wantsText = (question: string): boolean =>
  TEXT_WORDS.test(question) ||
  TO_A_NAME.test(question) ||
  question
    .split(/(?<=[.!?])\s+|\n+|[,;–—]\s+(?=(?:and|then|also)\s)/u)
    .some((sentence) => TELLS_SOMEBODY.test(sentence.trimStart()))

/** The memories that a text for somebody else may be written with. */
export const wishesOf = ({ memories }: KnownMemories): KnownMemories => ({
  memories: memories.filter(({ text }) => isWishes(text)),
})

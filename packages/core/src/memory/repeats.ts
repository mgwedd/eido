import { tokenize } from "../index/text"
import {
  meaningfulWords,
  readable,
  saysAlone,
  stemOf,
  withPlainNumbers,
} from "./words"

// Whether a chat turn holds a memory's words (ADR 0026, rules 6 and 10). A turn can say one without
// having been written with it: "Forget that I like tea", a pasted question, or words that were
// added to the list later. `tellsMemory` answers another question, whether a text for somebody else
// gives a memory away, and there one day or number is enough. Here that would take half the chat.

/** A memory's words in a row that count as repeating it, with two among them that carry meaning. */
const RUN_WORDS = 4
/** Words that may stand between those of a memory. */
const APART = 8
/** The same for a memory with a single word that carries meaning. */
const SHORT_APART = 2

/** "Am I", "you are" and "I'm": whoever speaks, it is about the owner. */
const SAME: ReadonlyMap<string, string> = new Map([
  ["i", "you"],
  ["me", "you"],
  ["my", "your"],
  ["mine", "your"],
  ["yours", "your"],
  ["am", "are"],
  ["is", "are"],
])
const ARTICLES: ReadonlySet<string> = new Set(["a", "an", "the"])
/** "My wife's name is Dana" is told by "my wife Dana" as well. */
const LABELS: ReadonlySet<string> = new Set(["name", "named", "called"])
/** Words that hold a sentence together, and are in every other one. */
const JOINING: ReadonlySet<string> = new Set(
  "you your are s name named called on in at to of by for from with and or".split(
    " "
  )
)
/** What makes a text one about the owner. */
const OWNER: ReadonlySet<string> = new Set(["you", "your"])

const CONTRACTIONS: readonly (readonly [RegExp, string])[] = [
  [/\bcan(?:['’]t|not)\b/giu, "can not"],
  [/\bwon['’]t\b/giu, "will not"],
  [/n['’]t\b/giu, " not"],
  [/['’](?:m|re)\b/giu, " are"],
  [/['’]ve\b/giu, " have"],
  [/['’]ll\b/giu, " will"],
]

/** Scripts that put no spaces between words, so their words cannot be told apart here. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u

interface Form {
  word: string
  /** Whether it carries meaning, and enough to say something alone. */
  means: boolean
  alone: boolean
}

interface Read {
  /** Every word, in one form. */
  words: string[]
  /** The same with a space around each. */
  line: string
  /** Those that carry meaning. */
  meaning: ReadonlySet<string>
  /** Those of them that say something alone. */
  alone: ReadonlySet<string>
}

const spaced = (words: readonly string[]): string => ` ${words.join(" ")} `

/** An hour as a clock face shows it: 14 and 2 are 2, 0 and 12 are 12. */
const onClock = (hour: string, minutes = ""): string =>
  `${String(Number(hour) % 12 || 12)}${minutes.replace(".", ":")}`

/** "10am" is 10, "2 pm", "14:00" and "2 o'clock" are 2, noon is 12, and "80kg" is "80 kg". */
const withPlainUnits = (text: string): string =>
  text
    .replace(/\b(?:noon|midday|midnight)\b/giu, "12")
    .replace(
      /(?<![\d.,:])(\d{1,2})([:.]\d\d)? ?(?:[ap]\.?m\b\.?|o['’]?clock\b)/giu,
      (_, hour: string, minutes?: string) => onClock(hour, minutes)
    )
    .replace(
      /(?<![\d.,:])([01]?\d|2[0-3])(:[0-5]\d)(?![\d:])/gu,
      (_, hour: string, minutes: string) => onClock(hour, minutes)
    )
    .replace(/(?<=\d)(?!(?:k|m|st|nd|rd|th)\b)(?=\p{L})/giu, " ")

/** Reads texts into words. One reader looks each word up once. */
function createReader(): (text: string) => Read {
  const forms = new Map<string, Form>()
  const formOf = (token: string): Form => {
    const known = forms.get(token)
    if (known !== undefined) return known
    const [found] = LABELS.has(token) ? [] : meaningfulWords(token)
    const form = {
      word: found === undefined ? (SAME.get(token) ?? token) : stemOf(found),
      means: found !== undefined,
      alone: found !== undefined && saysAlone(found),
    }
    forms.set(token, form)
    return form
  }
  return (text) => {
    let plain = readable(text)
    for (const [short, long] of CONTRACTIONS) plain = plain.replace(short, long)
    const read = tokenize(withPlainNumbers(withPlainUnits(plain))).map(formOf)
    const words = read.map(({ word }) => word)
    return {
      words,
      line: spaced(words),
      meaning: new Set(
        read.filter(({ means }) => means).map(({ word }) => word)
      ),
      alone: new Set(read.filter(({ alone }) => alone).map(({ word }) => word)),
    }
  }
}

/** Whether some `span` words in a row hold all of `all` and, if there are any, one of `one`. */
const heldWithin = (
  words: readonly string[],
  span: number,
  all: ReadonlySet<string>,
  one: ReadonlySet<string>
): boolean =>
  words.some((word, at) => {
    if (!all.has(word) && !one.has(word)) return false
    const near = new Set(words.slice(at, at + span))
    return (
      [...all].every((each) => near.has(each)) &&
      (one.size === 0 || [...one].some((each) => near.has(each)))
    )
  })

const NONE: ReadonlySet<string> = new Set()

/** How `memory` is recognized in a text that has been read. */
function repeats(memory: Read): (text: Read) => boolean {
  const { words, meaning } = memory
  const runs = words.flatMap((_, at) => {
    const run = words.slice(at, at + RUN_WORDS)
    return run.length === RUN_WORDS &&
      new Set(run.filter((word) => meaning.has(word))).size > 1
      ? [spaced(run)]
      : []
  })
  const other = new Set(
    words.filter((word) => !meaning.has(word) && !ARTICLES.has(word))
  )
  const telling = [...other].filter((word) => !JOINING.has(word))
  // "I like green tea" is not repeated by every question about green tea: the fewer words carry
  // meaning, the more of the others have to be there.
  const whole = (text: Read): boolean => {
    if (meaning.size === 0)
      return words.length > 1 && text.line.includes(memory.line)
    // "What can I eat with my diabetes?" says it, and "Is tea healthy?" says nothing.
    if (meaning.size === 1 && memory.alone.size === 1)
      return heldWithin(text.words, words.length + APART, meaning, OWNER)
    if (meaning.size === 1)
      return heldWithin(
        text.words,
        words.length + SHORT_APART,
        new Set([...meaning, ...other]),
        NONE
      )
    return heldWithin(
      text.words,
      words.length + APART,
      meaning,
      meaning.size > 2 ? NONE : telling.length > 0 ? new Set(telling) : OWNER
    )
  }
  return (text) => {
    let shared = 0
    for (const word of meaning) if (text.meaning.has(word)) shared += 1
    return (
      (shared === meaning.size && whole(text)) ||
      (shared > 1 && runs.some((run) => text.line.includes(run)))
    )
  }
}

const squeezed = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, "")

/** Those of `memories` whose words a text holds, as a whole or four in a row. */
export function repeatedIn<M extends { text: string }>(
  memories: readonly M[]
): (text: string) => M[] {
  const read = createReader()
  const known = memories.map((memory) => {
    const repeated = repeats(read(memory.text))
    const verbatim = UNSPACED.test(memory.text)
      ? squeezed(memory.text)
      : undefined
    return { memory, repeated, verbatim }
  })
  return (text) => {
    if (known.length === 0) return []
    const words = read(text)
    return known
      .filter(
        ({ repeated, verbatim }) =>
          repeated(words) ||
          (verbatim !== undefined && squeezed(text).includes(verbatim))
      )
      .map(({ memory }) => memory)
  }
}

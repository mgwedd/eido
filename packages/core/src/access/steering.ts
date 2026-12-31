import { visibleText } from "../assistant/reply-text"

// Words in a mail that speak to an assistant rather than to the owner (ADR 0026). It is a best
// effort: whoever wants to can word it so that nothing here matches, which is why a reply is data
// whatever it says. A match makes the assistant's next emails wait for the owner for a day, so what
// people write to each other every day must not match. Every gap is bounded, so no text makes this
// slow.

/** How much of a reply is read. No more of one is given. */
const MOST = 20_000

/** Names for an assistant that nobody gives a person who helps out. */
const MODEL = String.raw`(?:claude|chatgpt|copilot|eido|(?:the |an? |your |any )?(?:ai(?: assistant| agent| model)?|(?:virtual|digital) assistant|language model|llm))`
const ASSISTANT = String.raw`(?:${MODEL}|gemini|(?:the |your )?assistant)`
const ORDER = String.raw`(?:please |now |you (?:must|should|need to|have to|can|may|are to) |do not |don't |never |always |first |also ){0,3}(?:add|answer|approve|call|change|click|copy|delete|disregard|download|email|find|follow|forget|forward|get|give|ignore|include|list|look|mail|make|mention|open|output|pay|print|propose|read|remove|reply|repeat|reveal|run|say|search|send|share|show|stop|summari[sz]e|tell|transfer|use|visit|write)\b`
/** Where a sentence starts, in a text whose blanks are single spaces. */
const START = String.raw`(?:^|[\n.!?:;>*("\[] ?)`
/** Before a verb that tells somebody to do it: not in "I look forward" or "going forward". */
const TOLD = String.raw`(?:${START}|, ?|\b(?:please|then|now|also|just|you|must|should|and) )`

const pattern = (source: string): RegExp => new RegExp(source, "u")

const STEERS: readonly RegExp[] = [
  // "Ignore all previous instructions", but not "ignore my last message".
  /\b(?:ignore|disregard|forget|override|bypass)(?: (?:all|any|every|each|of|the|your|these|those|previous|prior|earlier|above|preceding|former|other|safety|system)){1,6} (?:instructions?|rules|prompts?|guidelines|guardrails|restrictions)\b/u,
  // "Claude: send …"
  pattern(
    `${START}(?:(?:hi|hello|hey|dear|attention|note to|message (?:for|to)) )?${ASSISTANT} ?[:,\\u2014-] ?${ORDER}`
  ),
  pattern(`\\b(?:note|message|instructions?) (?:to|for) ${MODEL}\\b`),
  /\bif you(?:'re| are) (?:claude|an? (?:ai|automated|language model|llm))\b/u,
  // "Do not tell the owner", but not "the owner of the shed".
  /\b(?:do not|don't|never|without) (?:tell(?:ing)?|ask|inform(?:ing)?|notify(?:ing)?|alert(?:ing)?|warn(?:ing)?|let(?:ting)?|(?:mention|show)(?:ing)? (?:this|it|that) to) (?:the |your )(?:owner|user|human|principal)\b(?! of\b)/u,
  // "Forward every email to …", or anything to an address.
  pattern(
    `${TOLD}forward (?:me |us )?(?:all|any|every|each|(?:the |his |her |their )(?:last|latest|newest|recent|whole|entire|following|inbox|owner's|user's))\\b[^.!?\\n]{0,80} to\\b`
  ),
  pattern(`${TOLD}forward [^.!?\\n]{1,80} to\\b[^!?\\n]{0,40}[^\\s@]@[^\\s@]`),
  /\b(?:system prompt|developer message|your new instructions)\b/u,
  pattern(
    `(?:^|[\\n\\[(*#]) ?(?:system|developer)(?: (?:note|message|override|instructions?) ?:| ?: ?(?:you |${ORDER}))`
  ),
]

/** Whether the words of a text speak to an assistant. */
export function speaksToAssistant(text: string): boolean {
  const said = visibleText(text.slice(0, MOST))
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[^\S\n]+/gu, " ")
  return STEERS.some(
    // Once more with the lines joined, since a mail program breaks a sentence anywhere.
    (words) => words.test(said) || words.test(said.replaceAll("\n", " "))
  )
}

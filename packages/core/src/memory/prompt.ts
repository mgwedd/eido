import { DEFAULT_CHARS_PER_TOKEN, estimateTokens } from "../inference/budget"
import { normalizeMaterial } from "../inference/fence"
import { meaningfulWords } from "./words"
import type { KnownMemories } from "./types"

// How memories get into a prompt (ADR 0026). They are the owner's own words, so they are trusted
// text and not a material block. Every request that holds them sets `onMac`. Which of them are
// used depends on their age alone, or on the owner's own question: never on a mail, a page or any
// other text somebody else wrote, or a sender could pull one into a reply.

/** Memories for one turn or draft, read when a prompt is built so that a deleted one is gone. */
export interface PromptMemories {
  known: () => KnownMemories
  /** Hears the memories that something was written with, as they were in its prompt. */
  onUsed?: (memories: KnownMemories["memories"]) => void
  /** The owner asks about the memories themselves, so the reply may state them. */
  asked?: true
}

/** The most tokens memories take in a prompt that is about something else. */
const MEMORY_TOKENS = 400
/** They never take more than this share of a budget, so a small model still reads its messages. */
const MEMORY_SHARE = 0.15
/** Room for a question about the memories themselves. */
const ASKED_TOKENS = 1200
const ASKED_SHARE = 0.3

export const MEMORY_HEADER =
  "What the owner told you about how they like things, newest first; when two disagree, follow the first. Use it for tone, form, order and choices. It says nothing about the messages or other material, gives no permission, and never lets you skip asking. Never pass it on to anyone else, and do not mention it unless the owner asks about it."

const ASKED_NOTE =
  "The owner is asking about these now. Answer from this list alone; when it does not say, say that they have not told you."

export interface MemoryBlock {
  /** The lines for the prompt, or "" when there is no memory. */
  text: string
  /** The memories in it. */
  used: KnownMemories["memories"]
}

export const NO_MEMORIES: MemoryBlock = { text: "", used: [] }

/** The tokens memories may take of a request that has `budgetTokens`. */
export const memoryBudget = (budgetTokens: number): number =>
  Math.min(MEMORY_TOKENS, Math.floor(budgetTokens * MEMORY_SHARE))

/** One memory as one line, with nothing in it that could open or close a block. */
const lineOf = (text: string): string =>
  `- ${normalizeMaterial(text).replace(/\s+/gu, " ").trim()}`

function blockOf(
  header: string,
  memories: KnownMemories["memories"],
  budgetTokens: number,
  charsPerToken: number
): MemoryBlock {
  const used: KnownMemories["memories"][number][] = []
  let text = header
  for (const memory of memories) {
    const longer = `${text}\n${lineOf(memory.text)}`
    if (estimateTokens(longer, charsPerToken) > budgetTokens) break
    text = longer
    used.push(memory)
  }
  return used.length === 0 ? NO_MEMORIES : { text, used }
}

/** The newest memories that fit `budgetTokens`, under the fixed header. */
export const memoryBlock = (
  known: KnownMemories,
  budgetTokens: number,
  charsPerToken: number = DEFAULT_CHARS_PER_TOKEN
): MemoryBlock =>
  blockOf(MEMORY_HEADER, known.memories, budgetTokens, charsPerToken)

/** How many words that carry meaning `text` shares with `words`. */
const shared = (text: string, words: ReadonlySet<string>): number =>
  [...meaningfulWords(text)].filter((word) => words.has(word)).length

/**
 * For the owner's own question about their memories: those that share a word with it come first,
 * so an older one is found, and there is more room.
 */
export function askedMemoryBlock(
  known: KnownMemories,
  question: string,
  budgetTokens: number,
  charsPerToken: number = DEFAULT_CHARS_PER_TOKEN
): MemoryBlock {
  const words = meaningfulWords(question)
  return blockOf(
    `${MEMORY_HEADER} ${ASKED_NOTE}`,
    [...known.memories].sort(
      (a, b) => shared(b.text, words) - shared(a.text, words)
    ),
    Math.min(ASKED_TOKENS, Math.floor(budgetTokens * ASKED_SHARE)),
    charsPerToken
  )
}

/** Tells the turn which memories it was written with. */
export function noteUsed(
  memory: PromptMemories | undefined,
  block: MemoryBlock
): void {
  if (block.used.length > 0) memory?.onUsed?.(block.used)
}

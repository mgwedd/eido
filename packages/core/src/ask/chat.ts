import type { InferenceTaskKind } from "@eido/schemas"
import type { Turn } from "../conversation/types"
import { PromptTooLargeError } from "../inference/errors"
import { DEFAULT_CHARS_PER_TOKEN, estimateTokens } from "../inference/budget"
import { MATERIAL_RULES } from "../inference/fence"
import type { ModelClient } from "../inference/types"
import {
  NO_MEMORIES,
  askedMemoryBlock,
  memoryBlock,
  memoryBudget,
  noteUsed,
} from "../memory/prompt"
import type { MemoryBlock } from "../memory/prompt"
import { isAboutKeeping } from "../memory/capture"
import { meaningfulWords, numbersIn } from "../memory/words"
import type { KnownMemories } from "../memory/types"
import { wantsText } from "../memory/wishes"
import {
  checkTags,
  claimsAbsence,
  claimsForgotten,
  claimsKept,
  claimsOwnerData,
} from "./answer"
import { orderedCapabilities } from "./capabilities"
import type { Leanings } from "./capabilities"
import { windowParts } from "./history"
import { createProvisionalStream } from "./stream"
import type { AskResult, ChatMemories } from "./types"

// The chat path of Ask (#1292): a plain conversational reply for a turn the router sends to
// `chat` (a greeting, thanks, what Eido can do, a general question). Its prompt holds only what
// code owns: the capability list in the owner's leaning order, the windowed conversation (model
// and summary turns fenced), what the owner told eido about how they like things, and the question.
// No search runs and no retrieved document is ever in it, so a reply cannot cite anything or know
// anything about the owner's data: code drops every citation tag and replaces a reply that states
// owner data with an offer to search.

/** Every chat call's kind. It is not on the gate's remote-eligible list, so it runs locally. */
export const CHAT_KIND = "ask.chat" satisfies InferenceTaskKind

/** Stable across requests, so the server's prompt cache keeps it. */
export const CHAT_SYSTEM = [
  "You are Eido, the owner's assistant, in a plain conversation: greetings, thanks, what you can do, and general questions.",
  "In this conversation you have not searched or read the owner's mail, calendar, files or to-dos. Never state or guess anything about them: no counts, names, dates, senders or contents. When the owner asks about their own data, offer to search for it.",
  "When the owner asks what you can do, answer only from the capability list in the request.",
  "You cannot save, change or delete anything you remember about the owner in a reply. Never say that you will remember, have noted or saved, or have forgotten or deleted something. The owner adds and deletes memories in Memories (/?open=memories).",
  "Never cite sources and never write tags such as [M1].",
  "Keep replies short.",
  MATERIAL_RULES,
].join("\n")

/** What replaces a chat reply that claimed the owner's data, or claimed something never happened. */
export const CHAT_SEARCH_OFFER =
  "I haven't searched your data for that. Ask me to look it up and I'll search."

/** What a chat reply comes to that claimed to have kept or deleted a memory. */
export const CHAT_MEMORY_UNCHANGED =
  "I haven’t changed what I remember. You can do that in Memories (/?open=memories)."

/** A reply of more than one sentence says something else as well. */
const MORE_THAN_ONE = /[.!?:]\s+\S|\n/u

/** The coverage label of a chat reply: nothing was searched or read. */
export const CHAT_COVERAGE_LABEL = "nothing searched"

export interface ChatDeps {
  /** The owner's leanings (`computeLeanings`); they order the capability list. */
  leanings: Leanings
  /**
   * Prior turns of this Ask conversation, oldest first, without the current question. The most
   * recent turns that fit the budget are kept; older ones are left out.
   */
  conversation?: readonly Turn[]
  /** The owner's IANA time zone, for the times of the prior turns. */
  timezone: string
  /** The input cap for the chat request, in estimated tokens. */
  budgetTokens: number
  /** Characters per estimated token, as configured for the model client. */
  charsPerToken?: number
  /**
   * Hears the reply as the local model writes it, for the streamed `delta` events. The text is
   * provisional, with citation tags left out; the returned result replaces it.
   */
  onText?: (delta: string) => void
  /** What the owner told eido about how they like things. */
  memory?: ChatMemories
}

function chatMemories(
  question: string,
  deps: ChatDeps,
  charsPerToken: number
): MemoryBlock {
  const { memory, budgetTokens } = deps
  if (memory === undefined) return NO_MEMORIES
  return memory.asked === true
    ? askedMemoryBlock(memory.known(), question, budgetTokens, charsPerToken)
    : memoryBlock(memory.known(), memoryBudget(budgetTokens), charsPerToken)
}

/**
 * `text` without the sentences that repeat a memory. "You prefer no meetings before 10" looks like
 * a claim about the calendar, and it is the answer when the owner asks what they told eido.
 */
function withoutMemories(
  text: string,
  memories: KnownMemories["memories"]
): string {
  return text
    .split(/(?<=[.!?])\s+|\n/u)
    .filter((sentence) => {
      const said = [...meaningfulWords(sentence)]
      return !memories.some((memory) => {
        const known = meaningfulWords(memory.text)
        const numbers = new Set(numbersIn(memory.text))
        return (
          said.some((word) => known.has(word)) &&
          numbersIn(sentence).every((number) => numbers.has(number))
        )
      })
    })
    .join("\n")
}

function capabilityText(leanings: Leanings): string {
  const capabilities = orderedCapabilities(leanings)
  const asked = capabilities.filter((c) => leanings[c.area] > 0)
  return [
    "What you can do (most asked first):",
    ...capabilities.map(
      (c) => `- ${c.area}: ${c.summary}. Example: "${c.example}"`
    ),
    ...(asked.length === 0
      ? []
      : [`The owner asks most about: ${asked.map((c) => c.area).join(", ")}.`]),
  ].join("\n")
}

/** A result with nothing searched and nothing cited. */
export function chatResult(
  fields: Pick<AskResult, "status" | "answer" | "droppedTags"> & {
    possiblyTruncated: boolean
    reason?: string
  }
): AskResult {
  return {
    ...fields,
    citations: [],
    coverage: {
      searched: 0,
      matched: 0,
      readInFull: 0,
      readPartially: 0,
      notRead: 0,
      label: CHAT_COVERAGE_LABEL,
    },
    facts: { matchCount: null },
    figures: [],
    followUps: [],
    route: "chat",
  }
}

const refused = (reason: string, possiblyTruncated = false): AskResult =>
  chatResult({
    status: "refused",
    answer: "",
    droppedTags: [],
    possiblyTruncated,
    reason,
  })

/**
 * Answers one chat turn with a single local `ask.chat` call. Run it inside a foreground job of the
 * inference queue and pass that job's client; a voice turn passes its relabelled client, so its
 * call carries `voice.turn` and stays local too. The result carries `route: "chat"`, no
 * citations, no figures and an empty coverage. A reply that states anything about the owner's
 * data or claims something never happened is replaced by `CHAT_SEARCH_OFFER`. One that claims to have
 * kept or deleted a memory, when the turn did not, is replaced by `CHAT_MEMORY_UNCHANGED`, or
 * followed by it when it holds more than that.
 */
export async function runChat(
  question: string,
  deps: ChatDeps,
  client: ModelClient
): Promise<AskResult> {
  const charsPerToken = deps.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN
  const head = `${capabilityText(deps.leanings)}\n\n`
  const plainTail = `Owner: ${question}`
  const tokensWith = (tail: string): number =>
    estimateTokens(CHAT_SYSTEM, charsPerToken) +
    estimateTokens(head + tail, charsPerToken)
  if (tokensWith(plainTail) > deps.budgetTokens)
    return refused("the question does not fit the model's context")
  let block = chatMemories(question, deps, charsPerToken)
  if (tokensWith(`${block.text}\n\n${plainTail}`) > deps.budgetTokens)
    block = NO_MEMORIES
  const remembers = block.used.length > 0
  const tail = remembers ? `${block.text}\n\n${plainTail}` : plainTail
  const fixedTokens = tokensWith(tail)
  const history = windowParts(
    deps.conversation ?? [],
    deps.budgetTokens - fixedTokens,
    charsPerToken,
    deps.timezone
  )

  const onText = deps.onText
  const stream =
    onText === undefined
      ? undefined
      : createProvisionalStream({ matches: 0, read: 0, searched: 0 }, onText)
  let replied
  try {
    replied = await client.complete(
      {
        kind: CHAT_KIND,
        system: CHAT_SYSTEM,
        messages: [{ role: "user", content: [head, ...history, tail] }],
        ...(remembers ? { onMac: true } : {}),
      },
      stream === undefined ? undefined : { onText: stream.push }
    )
  } catch (error) {
    if (error instanceof PromptTooLargeError)
      return refused("the conversation does not fit the model's context")
    throw error
  }

  const checked = checkTags(replied.text, new Set())
  if (checked.text === "")
    return refused(
      "the model returned an empty reply",
      replied.truncationSuspected
    )
  noteUsed(deps.memory, block)
  const stated =
    deps.memory?.asked === true
      ? withoutMemories(checked.text, block.used)
      : checked.text
  const asked = isAboutKeeping(question)
  // No turn deletes a memory. What it kept is said by code as well, so the reply may say it too.
  const claimsMemory =
    claimsForgotten(stated, asked) ||
    (deps.memory?.kept !== true && claimsKept(stated, asked))
  const claimsData = claimsAbsence(stated) || claimsOwnerData(stated)
  const result = chatResult({
    status: "answered",
    answer: claimsData ? CHAT_SEARCH_OFFER : checked.text,
    droppedTags: checked.dropped,
    possiblyTruncated: replied.truncationSuspected,
  })
  if (!claimsMemory) return result
  const saysMore =
    !claimsData &&
    (MORE_THAN_ONE.test(checked.text) ||
      deps.memory?.asked === true ||
      // "I'll remember that" may be a line of it.
      wantsText(question))
  return saysMore
    ? {
        ...result,
        answer: `${checked.text}\n\n${CHAT_MEMORY_UNCHANGED}`,
        memoryNote: CHAT_MEMORY_UNCHANGED,
      }
    : { ...result, answer: CHAT_MEMORY_UNCHANGED }
}

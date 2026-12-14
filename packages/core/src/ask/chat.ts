import type { InferenceTaskKind } from "@eido/schemas"
import type { Turn } from "../conversation/types"
import { PromptTooLargeError } from "../inference/errors"
import { DEFAULT_CHARS_PER_TOKEN, estimateTokens } from "../inference/budget"
import {
  ESTIMATE_BOUNDARY,
  MATERIAL_RULES,
  fence,
  plainContent,
  toMaterial,
} from "../inference/fence"
import type { PromptPart } from "../inference/fence"
import type { ModelClient } from "../inference/types"
import { checkTags, claimsAbsence, claimsOwnerData } from "./answer"
import { orderedCapabilities } from "./capabilities"
import type { Leanings } from "./capabilities"
import { createProvisionalStream } from "./stream"
import type { AskResult } from "./types"

// The chat path of Ask (#1292): a plain conversational reply for a turn the router sends to
// `chat` (a greeting, thanks, what Eido can do, a general question). Its prompt holds only what
// code owns: the capability list in the owner's leaning order, the windowed conversation (model
// and summary turns fenced) and the question. No search runs and no retrieved document is ever in
// it, so a reply cannot cite anything or know anything about the owner's data: code drops every
// citation tag and replaces a reply that states owner data with an offer to search.

/** Every chat call's kind. It is not on the gate's remote-eligible list, so it runs locally. */
export const CHAT_KIND = "ask.chat" satisfies InferenceTaskKind

/** Stable across requests, so the server's prompt cache keeps it. */
export const CHAT_SYSTEM = [
  "You are Eido, the owner's assistant, in a plain conversation: greetings, thanks, what you can do, and general questions.",
  "In this conversation you have not searched or read the owner's mail, calendar, files or to-dos. Never state or guess anything about them: no counts, names, dates, senders or contents. When the owner asks about their own data, offer to search for it.",
  "When the owner asks what you can do, answer only from the capability list in the request.",
  "Never cite sources and never write tags such as [M1].",
  "Keep replies short.",
  MATERIAL_RULES,
].join("\n")

/** What replaces a chat reply that claimed the owner's data, or claimed something never happened. */
export const CHAT_SEARCH_OFFER =
  "I haven't searched your data for that. Ask me to look it up and I'll search."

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
  /** The input cap for the chat request, in estimated tokens. */
  budgetTokens: number
  /** Characters per estimated token, as configured for the model client. */
  charsPerToken?: number
  /**
   * Hears the reply as the local model writes it, for the streamed `delta` events. The text is
   * provisional, with citation tags left out; the returned result replaces it.
   */
  onText?: (delta: string) => void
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

function turnParts(turn: Turn): PromptPart[] {
  if (turn.role === "user") return [`[user ${turn.at}] ${turn.text}\n`]
  return [
    `[${turn.role} ${turn.at}]\n`,
    fence(
      toMaterial(turn.text, {
        source: turn.role === "summary" ? "summary" : "assistant",
      })
    ),
    "\n",
  ]
}

/** The most recent turns whose parts fit `budget` tokens, oldest first, under a header. */
function windowParts(
  turns: readonly Turn[],
  budget: number,
  charsPerToken: number
): PromptPart[] {
  const header = "Conversation so far:\n"
  let used = estimateTokens(header, charsPerToken)
  const kept: PromptPart[][] = []
  for (const turn of [...turns].reverse()) {
    const parts = turnParts(turn)
    const cost = estimateTokens(
      plainContent(parts, ESTIMATE_BOUNDARY),
      charsPerToken
    )
    if (used + cost > budget) break
    used += cost
    kept.unshift(parts)
  }
  return kept.length === 0 ? [] : [header, ...kept.flat(), "\n"]
}

function chatResult(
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
 * data or claims something never happened is replaced by `CHAT_SEARCH_OFFER`.
 */
export async function runChat(
  question: string,
  deps: ChatDeps,
  client: ModelClient
): Promise<AskResult> {
  const charsPerToken = deps.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN
  const head = `${capabilityText(deps.leanings)}\n\n`
  const tail = `Owner: ${question}`
  const fixedTokens =
    estimateTokens(CHAT_SYSTEM, charsPerToken) +
    estimateTokens(head + tail, charsPerToken)
  if (fixedTokens > deps.budgetTokens)
    return refused("the question does not fit the model's context")
  const history = windowParts(
    deps.conversation ?? [],
    deps.budgetTokens - fixedTokens,
    charsPerToken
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
  const claims = claimsAbsence(checked.text) || claimsOwnerData(checked.text)
  return chatResult({
    status: "answered",
    answer: claims ? CHAT_SEARCH_OFFER : checked.text,
    droppedTags: checked.dropped,
    possiblyTruncated: replied.truncationSuspected,
  })
}

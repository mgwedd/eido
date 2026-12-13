import { InferenceError, PromptTooLargeError } from "../inference/errors"
import { fence, MATERIAL_RULES, toMaterial } from "../inference/fence"
import type { PromptPart } from "../inference/fence"
import type { InferenceQueue } from "../inference/queue"
import type { InferenceRequest } from "../inference/types"

// One closed-set choice: which of a few known options a write should use (a mail connector, an
// Apple calendar). The owner's pick wins; a single option needs no question; otherwise the local
// model suggests one (task kind `choice.resolve`, local only, ADR 0012 and ADR 0017) and core
// keeps its answer only when it names an option of the set. When the model is unsure, names
// nothing in the set, or cannot be asked, the owner must choose: the result never guesses.
// This never replaces a gate check; the gate's policy and approvals still decide the write.

/** One option the choice may land on: the value a write carries and how the owner knows it. */
export interface ChoiceOption {
  value: string
  label: string
}

/** What a choice came to. */
export type ChoiceOutcome =
  | { status: "chosen"; value: string; by: "owner" | "only" | "model" }
  /** No clear answer, or the owner's pick is not in the set: the owner picks from `options`. */
  | { status: "ask"; options: ChoiceOption[] }
  /** No option is known, so there is nothing to choose and nothing is pinned. */
  | { status: "none" }

export interface ChoiceQuestion {
  /** Code-written: what is being chosen, for example "Which mail account sends this email?". */
  question: string
  /** The owner's own words: trusted. */
  request: string
  /** Fenced context the choice may rest on, such as the proposed write's recipients. */
  material?: readonly PromptPart[]
  options: readonly ChoiceOption[]
  /** The value the owner picked, when they did. */
  picked?: string
}

/** The answer the model gives when nothing clearly points to one option. */
export const UNSURE = "unsure"

/** The stable prefix: identical for every choice, so the server can reuse its prompt cache. */
export const CHOICE_SYSTEM_PROMPT = [
  "You pick one option from a numbered list for the owner's request.",
  `Reply with JSON only: {"choice":"<number>"} for the option the owner's words or the material clearly point to, or {"choice":"${UNSURE}"}.`,
  `Answer ${UNSURE} when nothing clearly points to one option, or when more than one could fit. Never guess.`,
  MATERIAL_RULES,
].join("\n")

/** The options without repeats, in their given order: the first label for a value is kept. */
function distinct(options: readonly ChoiceOption[]): ChoiceOption[] {
  const byValue = new Map<string, ChoiceOption>()
  for (const option of options)
    if (!byValue.has(option.value)) byValue.set(option.value, option)
  return [...byValue.values()]
}

/** The key the model names an option by: its 1-based position, never the value itself. */
const keyOf = (index: number): string => String(index + 1)

/**
 * The `choice.resolve` request. Option labels can come from the owner's accounts or calendars,
 * so the list is fenced like any other material; the model answers with an option's number.
 */
export function choiceRequest(
  question: ChoiceQuestion,
  options: readonly ChoiceOption[]
): InferenceRequest {
  const listing = options
    .map((option, index) => `${keyOf(index)}. ${option.label}`)
    .join("\n")
  return {
    kind: "choice.resolve",
    system: CHOICE_SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: [
          `${question.question}\n\nThe owner's request:\n${question.request}\n\nOptions:\n`,
          fence(toMaterial(listing, { source: "document" })),
          ...(question.material === undefined || question.material.length === 0
            ? []
            : ["\n\nWhat the choice is for:\n", ...question.material]),
        ],
      },
    ],
    jsonSchema: {
      type: "object",
      properties: {
        choice: {
          type: "string",
          enum: [...options.map((_, index) => keyOf(index)), UNSURE],
        },
      },
      required: ["choice"],
      additionalProperties: false,
    },
    maxTokens: 16,
    temperature: 0,
  }
}

/**
 * The option the model's reply names, or undefined when it answered unsure, named a number outside
 * the list, or is not the reply the request asked for. The grammar already limits the answer, but
 * the reply is model output: it is checked against the set all the same.
 */
export function readChoice(
  text: string,
  options: readonly ChoiceOption[]
): ChoiceOption | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null || !("choice" in parsed))
    return undefined
  const { choice } = parsed
  if (typeof choice !== "string" || !/^[1-9][0-9]*$/.test(choice))
    return undefined
  return options[Number(choice) - 1]
}

/**
 * Settle one closed-set choice. The owner's pick is checked against the set (a pick outside it asks
 * again); a single option is
 * taken without asking; with two or more the local model is asked, and only an answer inside the
 * set is kept. Anything else asks the owner. A model that cannot answer (the server is down, the
 * prompt is too large) asks the owner too.
 */
export async function chooseOption(
  question: ChoiceQuestion,
  queue: InferenceQueue
): Promise<ChoiceOutcome> {
  const options = distinct(question.options)
  if (question.picked !== undefined) {
    const picked = options.find((option) => option.value === question.picked)
    return picked === undefined
      ? { status: "ask", options }
      : { status: "chosen", value: picked.value, by: "owner" }
  }
  const [only] = options
  if (only === undefined) return { status: "none" }
  if (options.length === 1)
    return { status: "chosen", value: only.value, by: "only" }
  let text: string
  try {
    text = (
      await queue.run("foreground", (client) =>
        client.complete(choiceRequest(question, options))
      )
    ).text
  } catch (error) {
    if (error instanceof InferenceError || error instanceof PromptTooLargeError)
      return { status: "ask", options }
    throw error
  }
  const suggested = readChoice(text, options)
  return suggested === undefined
    ? { status: "ask", options }
    : { status: "chosen", value: suggested.value, by: "model" }
}

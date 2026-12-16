import type { GateAssistantAskAnswer } from "@eido/schemas"
import { ask } from "../ask/ask"
import type { AskDeps } from "../ask/types"

// A remote assistant's question (#1338, ADR 0018): core's Ask answers it over the owner's index
// with the question fenced as untrusted material, and only the answer text goes back to the gate,
// which checks it again before anything leaves the Mac. The caller passes a local-only queue.

/** The answer schema's limit; a longer answer is cut so the gate can refuse it by size. */
export const ANSWER_MAX = 16_000

export async function assistantAsk(
  question: string,
  deps: Pick<AskDeps, "db" | "queue" | "budgetTokens">
): Promise<GateAssistantAskAnswer> {
  const result = await ask(question, { ...deps, fenceQuestion: true })
  if (result.status !== "answered") return { status: result.status, answer: "" }
  return { status: "answered", answer: result.answer.slice(0, ANSWER_MAX) }
}

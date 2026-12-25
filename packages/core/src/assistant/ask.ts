import { repeatsMaterial } from "@eido/gate"
import type { GateAssistantAskAnswer } from "@eido/schemas"
import { ask } from "../ask/ask"
import type { AskDeps } from "../ask/types"
import { MATERIAL_MAX, withinDeadline } from "./bounded"
import type { BoundedOptions } from "./bounded"

// A remote assistant's question (#1338, ADR 0018): core's Ask answers it over the owner's index
// with the question fenced as untrusted material, and only the answer text and the material it was
// written from go back to the gate. The gate redacts the answer, checks it against that material
// and drops the material; neither it nor the gate's own checks rely on what core says here. The
// caller passes a local-only queue. An answer that repeats its material word for word is already
// withheld here. The ask runs in the queue's assistant lane, behind the owner's own work.

/** The answer schema's limit; a longer answer is cut so the gate can refuse it by size. */
export const ANSWER_MAX = 16_000

export function assistantAsk(
  question: string,
  deps: Pick<AskDeps, "db" | "queue" | "budgetTokens">,
  options: BoundedOptions = {}
): Promise<GateAssistantAskAnswer> {
  return withinDeadline(deps.queue, options, async (queue) => {
    let material = ""
    const result = await ask(question, {
      ...deps,
      queue,
      fenceQuestion: true,
      onMaterial: (text) => {
        material = text
      },
    })
    if (result.status !== "answered")
      return { status: result.status, answer: "" }
    if (
      material.length > MATERIAL_MAX ||
      repeatsMaterial(result.answer, material)
    )
      return { status: "withheld", answer: "" }
    return {
      status: "answered",
      answer: result.answer.slice(0, ANSWER_MAX),
      material,
    }
  })
}

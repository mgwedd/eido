import { repeatsMaterial } from "@eido/gate"
import { askedFor, hideSecrets } from "@eido/schemas"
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

/**
 * What an answer may draw on: the mail, files and calendar the tool's description names, which is
 * what the owner turned on. Texts stay on the Mac (ADR 0017), so they are never searched here.
 */
export const ASSISTANT_SOURCES = [
  "gmail",
  "proton",
  "drive",
  "files",
  "proton-drive",
  "upload",
  "apple-eventkit",
] as const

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
      sources: ASSISTANT_SOURCES,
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
    // The model read the mail as it is, so whatever that gives away is hidden in the answer.
    const answer = hideSecrets(result.answer, {
      under: askedFor(question),
      item: [{ text: material }],
    })
    return {
      status: "answered",
      answer: answer.slice(0, ANSWER_MAX),
      material,
    }
  })
}

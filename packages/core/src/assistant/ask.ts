import { ASK_TIMEOUT_MS } from "@eido/gate"
import { askedFor, hideSecrets } from "@eido/schemas"
import type { GateAssistantAskAnswer } from "@eido/schemas"
import { ask } from "../ask/ask"
import type { AskDeps } from "../ask/types"
import type { InferenceQueue } from "../inference/queue"
import type { ModelClient } from "../inference/types"
import { repeatsMaterial } from "./verbatim"

// A remote assistant's question (#1338, ADR 0018): core's Ask answers it over the owner's index
// with the question fenced as untrusted material, and only the answer text goes back to the gate,
// which checks it again before anything leaves the Mac. The caller passes a local-only queue. An
// answer that repeats its material word for word is withheld here (`verbatim.ts`). The ask runs in
// the queue's assistant lane, behind the owner's own work, and stops at the gate's deadline: past
// it the gate has given up, so the model's time goes back to the owner.

/** The answer schema's limit; a longer answer is cut so the gate can refuse it by size. */
export const ANSWER_MAX = 16_000

/**
 * What the answer may draw on: the mail, files and calendar the tool's description names, which is
 * what the owner turned on. Texts stay on the Mac (ADR 0017), so they are never searched here.
 */
const SOURCES = [
  "gmail",
  "proton",
  "drive",
  "files",
  "proton-drive",
  "upload",
  "apple-eventkit",
] as const

export type AssistantAskOptions = {
  /** Aborted when core stops; the ask stops with it. */
  signal?: AbortSignal
  /** How long the ask may run, queued or not; the gate's own wait by default. */
  deadlineMs?: number
}

/** `queue` whose jobs are dropped, and whose model calls are cut off, once `signal` aborts. */
function bounded(queue: InferenceQueue, signal: AbortSignal): InferenceQueue {
  const client = (inner: ModelClient): ModelClient => ({
    complete: (request, options) =>
      inner.complete(request, { ...options, signal }),
  })
  return {
    run: (lane, job) =>
      queue.run(lane, (inner) => job(client(inner)), { signal }),
    runBatched: (items, plan, job) =>
      queue.runBatched(
        items,
        plan,
        (batch, inner) => job(batch, client(inner)),
        {
          signal,
        }
      ),
    get pending() {
      return queue.pending
    },
  }
}

export async function assistantAsk(
  question: string,
  deps: Pick<AskDeps, "db" | "queue" | "budgetTokens">,
  options: AssistantAskOptions = {}
): Promise<GateAssistantAskAnswer> {
  const controller = new AbortController()
  const stop = (): void => {
    controller.abort()
  }
  const timer = setTimeout(stop, options.deadlineMs ?? ASK_TIMEOUT_MS)
  if (options.signal?.aborted === true) stop()
  options.signal?.addEventListener("abort", stop, { once: true })
  let material = ""
  try {
    const result = await ask(question, {
      ...deps,
      queue: bounded(deps.queue, controller.signal),
      fenceQuestion: true,
      sources: SOURCES,
      onMaterial: (text) => {
        material = text
      },
    })
    if (result.status !== "answered")
      return { status: result.status, answer: "" }
    if (repeatsMaterial(result.answer, material))
      return { status: "withheld", answer: "" }
    // The model read the mail as it is, so whatever that gives away is hidden in the answer.
    const under = askedFor(question)
    const answer = hideSecrets(result.answer, {
      under,
      item: [{ text: material }],
    })
    return { status: "answered", answer: answer.slice(0, ANSWER_MAX) }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", stop)
  }
}

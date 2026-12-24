import { ASK_TIMEOUT_MS } from "@eido/gate"
import { askedFor } from "@eido/schemas"
import type { GateAssistantAskAnswer } from "@eido/schemas"
import { createAskSources } from "../access/sources"
import type { AccessModel } from "../access/model"
import type { AccessRules } from "../access/rules"
import { withoutSecrets } from "../access/text"
import type { UnitReader } from "../access/units"
import { ask } from "../ask/ask"
import type { AskDeps } from "../ask/types"
import type { InferenceQueue } from "../inference/queue"
import type { ModelClient } from "../inference/types"
import { repeatsMaterial } from "./verbatim"

// A remote assistant's question (#1338, ADR 0018): core's Ask answers it over the owner's index
// with the question fenced as untrusted material, and only the answer text goes back to the gate,
// which checks it again before anything leaves the Mac. The caller passes a local-only queue. An
// answer that repeats its material word for word is withheld here (`verbatim.ts`). The owner's
// access rules decide what it draws on (ADR 0023): a document they do not open to the asker is
// never read, and the answer goes with the facts of every item that was, for the gate to decide
// again. The ask runs in the queue's assistant lane, behind the owner's own work, and stops at the
// gate's deadline: past it the gate has given up, so the model's time goes back to the owner.

/** The answer schema's limit; a longer answer is cut so the gate can refuse it by size. */
export const ANSWER_MAX = 16_000

export type AssistantQuestion = {
  question: string
  /** Who asked, by the id the owner's rules know them by. */
  party: string
  rules: AccessRules
}

export type AssistantAskDeps = Pick<
  AskDeps,
  "db" | "queue" | "budgetTokens"
> & {
  reader: UnitReader
  model: Pick<AccessModel, "modelId" | "contextTokens">
  /** Hears of items whose judgement was not ready in time. */
  wanted?: Parameters<typeof createAskSources>[0]["wanted"]
}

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
  { question, party, rules }: AssistantQuestion,
  deps: AssistantAskDeps,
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
  let documents: readonly string[] = []
  const { db, queue, budgetTokens, reader, model, wanted } = deps
  const sources = createAskSources({
    db,
    reader,
    model,
    rules,
    party,
    signal: controller.signal,
    ...(wanted === undefined ? {} : { wanted }),
  })
  const nothing = (
    status: "refused" | "no_match" | "withheld"
  ): GateAssistantAskAnswer => ({ status, answer: "", used: [] })
  try {
    if (sources.access.sources.length === 0) return nothing("no_match")
    const result = await ask(question, {
      db,
      budgetTokens,
      queue: bounded(queue, controller.signal),
      fenceQuestion: true,
      access: sources.access,
      onMaterial: (text, read) => {
        material = text
        documents = read
      },
    })
    if (result.status !== "answered") return nothing(result.status)
    if (repeatsMaterial(result.answer, material)) return nothing("withheld")
    return {
      status: "answered",
      answer: withoutSecrets(result.answer, {
        under: askedFor(question),
      }).slice(0, ANSWER_MAX),
      used: sources.used(documents),
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", stop)
  }
}

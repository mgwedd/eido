import { ASK_TIMEOUT_MS } from "@eido/gate"
import { askedFor } from "@eido/schemas"
import type {
  AccessArea,
  GateAssistantApart,
  GateAssistantAskAnswer,
  GateAssistantMailScope,
} from "@eido/schemas"
import { createAskSources } from "../access/sources"
import type { AccessModel } from "../access/model"
import type { AccessRules } from "../access/rules"
import { withoutSecrets } from "../access/text"
import type { UnitReader } from "../access/units"
import { ask } from "../ask/ask"
import type { AskDeps } from "../ask/types"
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
  /** What that party wrote by stand-in (ADR 0025), which is left out. */
  apart?: GateAssistantApart | undefined
  /** The mails the question is answered over, and nothing else. */
  mail?: GateAssistantMailScope | undefined
}

export type AssistantAskDeps = Pick<
  AskDeps,
  "db" | "queue" | "budgetTokens" | "timezone"
> & {
  reader: UnitReader
  /** Whether the texts that are stored are those of the conversations the owner has open now. */
  textsCurrent: () => boolean
  model: Pick<AccessModel, "modelId">
} & Pick<Parameters<typeof createAskSources>[0], "wanted" | "stepMs" | "now">

export type AssistantAskOptions = {
  /** Aborted when core stops; the ask stops with it. */
  signal?: AbortSignal
  /** How long the ask may run, queued or not; the gate's own wait by default. */
  deadlineMs?: number
}

export async function assistantAsk(
  { question, party, rules, apart, mail }: AssistantQuestion,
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
  const { db, queue, budgetTokens, timezone, reader, model, wanted, stepMs } =
    deps
  const { now } = deps
  const openNow = <Unit extends { area: AccessArea }>(
    unit: Unit | undefined
  ): Unit | undefined =>
    unit?.area === "texts" && !deps.textsCurrent() ? undefined : unit
  const sources = createAskSources({
    db,
    reader: {
      ...reader,
      placed: (ref) => openNow(reader.placed(ref)),
      read: (ref) => openNow(reader.read(ref)),
    },
    model,
    rules,
    party,
    apart,
    signal: controller.signal,
    ...(wanted === undefined ? {} : { wanted }),
    ...(stepMs === undefined ? {} : { stepMs }),
    ...(now === undefined ? {} : { now }),
    ...(mail === undefined ? {} : { scope: mail }),
  })
  const nothing = (
    status: "refused" | "no_match" | "withheld"
  ): GateAssistantAskAnswer => ({ status, answer: "", used: [] })
  try {
    if (sources.access.sources.length === 0) return nothing("no_match")
    const result = await ask(question, {
      db,
      budgetTokens,
      timezone,
      queue,
      signal: controller.signal,
      fenceQuestion: true,
      access: sources.access,
      onMaterial: (text, read) => {
        material = text
        documents = read
      },
    })
    if (result.status !== "answered") return nothing(result.status)
    if (repeatsMaterial(result.answer, material)) return nothing("withheld")
    const used = sources.used(documents)
    // Closed while the model wrote the answer.
    if (used.some(({ area }) => area === "texts") && !deps.textsCurrent())
      return nothing("withheld")
    return {
      status: "answered",
      answer: withoutSecrets(result.answer, {
        under: askedFor(question),
      }).slice(0, ANSWER_MAX),
      used,
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", stop)
  }
}

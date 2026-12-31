// Test support for prepared replies: synthetic threads with an owed reply and a scripted model.
import type { DatabaseSync } from "node:sqlite"
import { markSentComplete } from "../connectors/mail/sent"
import { mail } from "../context/context.test-support"
import type { MailSpec } from "../context/context.test-support"
import { ESTIMATE_BOUNDARY, plainContent } from "../inference/fence"
import { createInferenceQueue } from "../inference/queue"
import type { InferenceQueue } from "../inference/queue"
import type { InferenceRequest, InferenceResult } from "../inference/types"
import { addDocs } from "../ledger/ledger.test-support"
import { insertObligation } from "../ledger/store"
import type { PrepareDeps } from "./prepare"

export const NOW = new Date("2030-03-01T12:00:00.000Z")

export interface OwedSpec {
  thread: string
  entityId: string
  /** Oldest first. The obligation is on the last one unless `anchor` names another. */
  mails: (Partial<MailSpec> & { body: string })[]
  anchor?: number
  source?: "gmail" | "proton"
  direction?: "owed" | "waiting"
  status?: "open" | "done" | "dismissed"
}

/** Stores a thread from Cleo Varn to Bram Oster with an obligation on it; returns the row's id. */
export function owe(db: DatabaseSync, spec: OwedSpec): Promise<number> {
  const shas = addDocs(
    db,
    spec.mails.map((given, index) => ({
      ...mail({
        id: `${spec.thread}-${String(index + 1)}`,
        date: `2030-02-0${String(index + 1)}T08:00:00.000Z`,
        subject: "Lease renewal",
        from: "Cleo Varn",
        threadId: spec.thread,
        ...given,
      }),
      source: spec.source ?? "gmail",
      entityId: spec.entityId,
    }))
  )
  // The sent mail is in, so an open row really is unanswered.
  markSentComplete(db, "gmail")
  return insertObligation(db, {
    entityId: spec.entityId,
    action: "Reply to Cleo Varn",
    status: spec.status ?? "open",
    docId: shas[spec.anchor ?? shas.length - 1] ?? "",
    span: { start: 0, end: 5 },
    direction: spec.direction ?? "owed",
    threadId: `key-${spec.thread}`,
    anchorMessageId: `<${spec.thread}@example.invalid>`,
  })
}

export const PLAIN_REPLY = {
  summary: ["Cleo asks whether the lease can be renewed."],
  ask: { text: "An answer on the renewal", cite: "m1" },
  deadline: null,
  options: [{ outcome: "Answer", body: "Hello Cleo, thank you for asking." }],
}

type Scripted = unknown

/** One model answer: the JSON to reply with, or an error, or a reply cut in one of two ways. */
export type Step =
  { json: Scripted } | { error: Error } | { cut: "reply" | "prompt" }

export interface ScriptedModel {
  queue: InferenceQueue
  requests: InferenceRequest[]
  /** The user turn of each request, as sent. */
  prompts: string[]
}

/** Answers from `steps` in order; the last one repeats. */
export function scriptedModel(steps: Step[]): ScriptedModel {
  const requests: InferenceRequest[] = []
  const prompts: string[] = []
  const queue = createInferenceQueue({
    complete(request): Promise<InferenceResult> {
      requests.push(request)
      prompts.push(
        request.messages
          .map((message) => plainContent(message.content, ESTIMATE_BOUNDARY))
          .join("\n")
      )
      const step = steps[Math.min(requests.length, steps.length) - 1]
      if (step === undefined) throw new Error("no scripted reply")
      if ("error" in step) return Promise.reject(step.error)
      return Promise.resolve({
        text: "json" in step ? JSON.stringify(step.json) : '{"summary":["cut',
        estimatedPromptTokens: 1,
        reportedPromptTokens: 1,
        truncationSuspected: "cut" in step && step.cut === "prompt",
        finishReason: "cut" in step && step.cut === "reply" ? "length" : "stop",
      })
    },
  })
  return { queue, requests, prompts }
}

export const depsFor = (
  db: DatabaseSync,
  model: ScriptedModel,
  over: Partial<PrepareDeps> = {}
): PrepareDeps => ({
  db,
  queue: model.queue,
  modelId: "test-model",
  contextTokens: 8192,
  ownerName: "Bram Oster",
  timezone: "Etc/UTC",
  now: () => NOW,
  ...over,
})

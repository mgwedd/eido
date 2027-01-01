import { randomUUID } from "node:crypto"
import { validateGateAssistantWorkPoll } from "@eido/schemas"
import type {
  GateAssistantAskAnswer,
  GateAssistantChanges,
  GateAssistantLookFacts,
  GateAssistantLookReplies,
  GateAssistantLookTexts,
  GateAssistantReplyTracking,
  GateAssistantTextTarget,
  GateAssistantSources,
  GateAssistantWorkFailure,
  GateAssistantWorkPoll,
} from "@eido/schemas"
import { call, expect, refusal } from "./client"
import type { IntentClientOptions } from "./client"

// Core's side of the assistant work channel (#1337, ADR 0018 amendment): core long-polls the
// gate's data-plane socket for the jobs the remote assistant waits on, and posts each answer.
// Each client polls under its own random id, so the gate can tell a restarted core from the one
// it handed a job to, and hands that job again.

/** The gate holds a poll for up to 25 s; this leaves room for a loaded runner. */
const POLL_TIMEOUT_MS = 35_000
const ANSWER_TIMEOUT_MS = 2000

export type AssistantWorkJob = GateAssistantWorkPoll["jobs"][number]
export type AssistantWorkAnswer =
  | GateAssistantReplyTracking
  | GateAssistantAskAnswer
  | GateAssistantLookFacts
  | GateAssistantLookReplies
  | GateAssistantLookTexts
  | GateAssistantChanges
  | GateAssistantSources
  | GateAssistantTextTarget
  | GateAssistantWorkFailure
/** The owner's rules in force and words for sensitive subjects, as a poll carries them (ADR 0023). */
export type AssistantWorkAccess = NonNullable<GateAssistantWorkPoll["access"]>

export type AssistantWorkClientOptions = IntentClientOptions & {
  /** Hears the rules each poll carries, so core can prepare only what someone could be given. */
  onAccess?: (access: AssistantWorkAccess) => void
}

export type AssistantWorkClient = {
  /**
   * The next jobs, or none after the gate's wait. Rejects with GateRequestError (404 when the
   * gate runs without the assistant) or GateUnavailableError; `signal` aborts the wait.
   */
  next: (signal?: AbortSignal) => Promise<AssistantWorkJob[]>
  /** Posts core's answer to one job; rejects with GateRequestError 404 when the job is gone. */
  answer: (id: string, body: AssistantWorkAnswer) => Promise<void>
}

export function createAssistantWorkClient(
  options: AssistantWorkClientOptions
): AssistantWorkClient {
  const pollPath = `/assistant/work?poller=${randomUUID()}`
  const answerOptions = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? ANSWER_TIMEOUT_MS,
  }
  return {
    next: async (signal) => {
      const poll = expect(
        await call(
          {
            socketPath: options.socketPath,
            timeoutMs: POLL_TIMEOUT_MS,
            ...(signal === undefined ? {} : { signal }),
          },
          "GET",
          pollPath
        ),
        [200],
        validateGateAssistantWorkPoll,
        "GateAssistantWorkPoll"
      )
      if (poll.access !== undefined) options.onAccess?.(poll.access)
      return poll.jobs
    },
    answer: async (id, body) => {
      const reply = await call(
        answerOptions,
        "POST",
        `/assistant/work/${encodeURIComponent(id)}`,
        body
      )
      if (reply.status !== 200) throw refusal(reply)
    },
  }
}

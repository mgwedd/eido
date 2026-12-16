import { setTimeout as sleep } from "node:timers/promises"
import { GateRequestError } from "@eido/gate"
import type {
  AssistantWorkAnswer,
  AssistantWorkClient,
  AssistantWorkJob,
} from "@eido/gate"
import type { Logger } from "@eido/schemas"

// Core's loop on the gate's assistant work channel (#1337, ADR 0018 amendment). The gate never
// calls core: core long-polls the gate for the jobs a remote assistant waits on, answers each
// from its own index, and posts the answer back. A job core cannot answer gets `{failed: true}`.
// Jobs are answered concurrently with the next poll; `stop` waits for those still running.

/** A gate without the remote assistant answers 404; ask again after a minute. */
export const ABSENT_RETRY_MS = 60_000
/** Any other failure, such as the gate restarting. */
export const FAILED_RETRY_MS = 5_000

/** Answers one job; `signal` aborts when the poller stops, so long work stops with it. */
export type AssistantWorkHandler = (
  job: AssistantWorkJob["job"],
  signal: AbortSignal
) => AssistantWorkAnswer | Promise<AssistantWorkAnswer>

export type AssistantWorkPoller = { stop: () => Promise<void> }

export function startAssistantWork(options: {
  client: AssistantWorkClient
  handle: AssistantWorkHandler
  log: Logger
  absentRetryMs?: number
  failedRetryMs?: number
}): AssistantWorkPoller {
  const { client, handle, log } = options
  const controller = new AbortController()
  const { signal } = controller
  // Logs a poll state only when it changes, so a gate without the assistant writes one line.
  let state = "polling"
  const enter = (next: string, status?: number): void => {
    if (next === state) return
    state = next
    log(
      `assistant_work.${next}`,
      status === undefined ? {} : { status },
      next === "polling" ? "info" : "warn"
    )
  }

  const answerJob = async ({ id, job }: AssistantWorkJob): Promise<void> => {
    let answer: AssistantWorkAnswer
    try {
      answer = await handle(job, signal)
    } catch {
      log("assistant_work.job_failed", { kind: job.kind }, "warn")
      answer = { failed: true }
    }
    try {
      await client.answer(id, answer)
    } catch (error) {
      const status = error instanceof GateRequestError ? error.status : 0
      log("assistant_work.answer_failed", { kind: job.kind, status }, "warn")
    }
  }

  const inFlight = new Set<Promise<void>>()

  const loop = async (): Promise<void> => {
    while (!signal.aborted) {
      let jobs: AssistantWorkJob[]
      try {
        jobs = await client.next(signal)
      } catch (error) {
        if (signal.aborted) return
        const absent = error instanceof GateRequestError && error.status === 404
        if (absent) enter("absent", 404)
        else
          enter(
            "failing",
            error instanceof GateRequestError ? error.status : undefined
          )
        await sleep(
          absent
            ? (options.absentRetryMs ?? ABSENT_RETRY_MS)
            : (options.failedRetryMs ?? FAILED_RETRY_MS),
          undefined,
          { signal }
        ).catch(() => undefined)
        continue
      }
      enter("polling")
      // Answered beside the next poll: a local-model ask runs for tens of seconds, and a quick
      // job queued meanwhile must not wait behind it past its own timeout.
      for (const job of jobs) {
        const answering: Promise<void> = answerJob(job).finally(() =>
          inFlight.delete(answering)
        )
        inFlight.add(answering)
      }
    }
  }

  const running = loop()
  return {
    stop: async () => {
      controller.abort()
      await running
      await Promise.all(inFlight)
    },
  }
}

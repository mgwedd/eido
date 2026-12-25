import { ASK_TIMEOUT_MS } from "@eido/gate"
import type { InferenceQueue } from "../inference/queue"
import type { ModelClient } from "../inference/types"

// Model work for a remote assistant's job (#1338, #1460) runs behind the owner's own work and stops
// at the gate's deadline: past it the gate has given up, so the model's time goes back to the owner.

export type BoundedOptions = {
  /** Aborted when core stops; the work stops with it. */
  signal?: AbortSignal
  /** How long the work may run, queued or not; the gate's own wait by default. */
  deadlineMs?: number
}

/** The gate refuses an answer whose material is longer (the answer schemas' limit). */
export const MATERIAL_MAX = 120_000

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

/** Runs `work` with a queue that stops at the deadline or when core stops. */
export async function withinDeadline<T>(
  queue: InferenceQueue,
  options: BoundedOptions,
  work: (queue: InferenceQueue) => Promise<T>
): Promise<T> {
  const controller = new AbortController()
  const stop = (): void => {
    controller.abort()
  }
  const timer = setTimeout(stop, options.deadlineMs ?? ASK_TIMEOUT_MS)
  if (options.signal?.aborted === true) stop()
  options.signal?.addEventListener("abort", stop, { once: true })
  try {
    return await work(bounded(queue, controller.signal))
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", stop)
  }
}

import type { InferenceQueue } from "./queue"
import type { ModelClient } from "./types"

// One signal for everything a question runs. The queue drops a job that still waits and leaves a
// running one alone, so the running job's model calls carry the signal too: aborting closes the
// connection to the model and the next job starts.

/** `work`, or a rejection with the signal's reason as soon as it aborts. */
export function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  if (signal === undefined) return work
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => {
      reject(signal.reason as Error)
    }
    if (signal.aborted) stop()
    else signal.addEventListener("abort", stop, { once: true })
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", stop)
    })
  })
}

const joined = (
  own: AbortSignal | undefined,
  signal: AbortSignal
): AbortSignal => (own === undefined ? signal : AbortSignal.any([own, signal]))

function abortableClient(
  client: ModelClient,
  signal: AbortSignal
): ModelClient {
  return {
    async complete(request, options) {
      // A job between two model calls when it is stopped does not start the next one.
      signal.throwIfAborted()
      // A provider that ignores its signal cannot hold the queue either.
      return untilAborted(
        client.complete(request, {
          ...options,
          signal: joined(options?.signal, signal),
        }),
        signal
      )
    },
  }
}

/** `queue` whose jobs are dropped, and whose model calls are cut off, once `signal` aborts. */
export function abortable(
  queue: InferenceQueue,
  signal: AbortSignal
): InferenceQueue {
  return {
    run: (lane, job, options) =>
      queue.run(lane, (client) => job(abortableClient(client, signal)), {
        ...options,
        signal: joined(options?.signal, signal),
      }),
    runBatched: (items, plan, job, options) =>
      queue.runBatched(
        items,
        plan,
        (batch, client) => job(batch, abortableClient(client, signal)),
        { ...options, signal: joined(options?.signal, signal) }
      ),
    get pending() {
      return queue.pending
    },
  }
}

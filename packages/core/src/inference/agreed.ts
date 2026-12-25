import type { InferenceQueue } from "./queue"
import type { ModelClient } from "./types"

/**
 * `queue` whose model calls go to no vendor but those the owner agreed to for one question. It only
 * takes away: a vendor also has to be on the list they signed. `undefined` leaves the queue as it is.
 */
export function onlyAsking(
  queue: InferenceQueue,
  outside: readonly string[] | undefined
): InferenceQueue {
  if (outside === undefined) return queue
  const agreed = (client: ModelClient): ModelClient => ({
    complete: (request, options) =>
      client.complete(request, { ...options, outside }),
  })
  return {
    run: (lane, job, options) =>
      queue.run(lane, (client) => job(agreed(client)), options),
    runBatched: (items, plan, job, options) =>
      queue.runBatched(
        items,
        plan,
        (batch, client) => job(batch, agreed(client)),
        options
      ),
    get pending() {
      return queue.pending
    },
  }
}

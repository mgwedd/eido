import type { InferenceQueue } from "../inference/queue"
import type { InferenceRequest, ModelClient } from "../inference/types"

/**
 * `queue` whose jobs see a client that sets `fields` on every request, so a rule for the whole
 * turn holds whatever step of the pipeline makes the call.
 */
export function queueWith(
  queue: InferenceQueue,
  fields: Partial<Pick<InferenceRequest, "kind" | "onMac">>
): InferenceQueue {
  const withFields = (client: ModelClient): ModelClient => ({
    complete: (request, options) =>
      client.complete({ ...request, ...fields }, options),
  })
  return {
    run: (lane, job, options) =>
      queue.run(lane, (client) => job(withFields(client)), options),
    runBatched: (items, plan, job, options) =>
      queue.runBatched(
        items,
        plan,
        (batch, client) => job(batch, withFields(client)),
        options
      ),
    get pending() {
      return queue.pending
    },
  }
}

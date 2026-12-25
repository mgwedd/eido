import { untilAborted } from "../inference/abortable"

// A question gives the model back while an AI outside eido answers it, so the next question can be
// answered first. Within one conversation it must not be: the answers are stored in the order they
// come, under the questions they belong to.

/** Runs `work` once everything that came before it in the same conversation has ended. */
export type ConversationOrder = <T>(
  conversationId: string,
  signal: AbortSignal,
  work: () => Promise<T>
) => Promise<T>

export function createConversationOrder(): ConversationOrder {
  const last = new Map<string, Promise<void>>()
  return async (conversationId, signal, work) => {
    const earlier = last.get(conversationId) ?? Promise.resolve()
    let end: () => void = () => undefined
    const own = new Promise<void>((resolve) => (end = resolve))
    // One that is stopped while it waits still leaves the next one waiting for those before it.
    const all = earlier.then(() => own)
    last.set(conversationId, all)
    void all.then(() => {
      if (last.get(conversationId) === all) last.delete(conversationId)
    })
    try {
      await untilAborted(earlier, signal)
      return await work()
    } finally {
      end()
    }
  }
}

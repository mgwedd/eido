// Model work done before anyone asks for it, so the next question does not wait for it. It is
// never waited for, and whatever the owner asks for cuts it off at once.

/**
 * How long what was read when the app opened counts as read. Less than the two idle minutes after
 * which llama-server unloads the model and what it read (`IDLE_SECONDS`, infra/llama/server.ts), so
 * an app opened after that loads it before the question.
 */
export const READ_AGAIN_MS = 60_000

export interface EarlyWork {
  /** `work` as the owner asks for it: it cuts off what runs early, and none is begun by an opened app until it ends. */
  first: <A extends unknown[], R>(
    work: (...args: A) => Promise<R>
  ) => (...args: A) => Promise<R>
  /** Runs `work` early. One that fails or is cut off is dropped. */
  start: (work: (signal: AbortSignal) => Promise<unknown>) => void
  /** The app opened: runs `opening` early, unless something runs or it ran a short while ago. */
  opened: () => void
  /** Cuts off what runs early. */
  stop: () => void
}

export function createEarlyWork(
  opening: (signal: AbortSignal) => Promise<unknown>,
  now: () => number = () => performance.now()
): EarlyWork {
  const running = new Set<AbortController>()
  let asked = 0
  let readAt = -Infinity

  const stop = (): void => {
    for (const work of running) work.abort()
  }
  const start: EarlyWork["start"] = (work) => {
    const own = new AbortController()
    running.add(own)
    void Promise.resolve(own.signal)
      .then(work)
      .catch(() => undefined)
      .finally(() => running.delete(own))
  }
  return {
    first:
      (work) =>
      async (...args) => {
        asked++
        stop()
        try {
          return await work(...args)
        } finally {
          asked--
        }
      },
    start,
    opened: () => {
      if (asked > 0 || running.size > 0 || now() - readAt < READ_AGAIN_MS)
        return
      start(async (signal) => {
        await opening(signal)
        readAt = now()
      })
    },
    stop,
  }
}

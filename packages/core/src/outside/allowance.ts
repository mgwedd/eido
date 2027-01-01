// A limit on time that is only counted while it is used. A question waits for the Mac's own model
// and for others in the queue as well, and none of that may use up what a step here is given.

export interface Allowance {
  /** Whether nothing is left. */
  over: () => boolean
  /** Runs `work` with a signal that aborts when the time is up. */
  spend: <T>(work: (end: AbortSignal) => Promise<T>) => Promise<T>
}

export function allowance(ms: number): Allowance {
  let left = ms
  return {
    over: () => left <= 0,
    async spend(work) {
      const from = performance.now()
      const end = AbortSignal.timeout(Math.max(0, Math.ceil(left)))
      try {
        return await work(end)
      } finally {
        // A timer can fire a moment early, and then all of it was used.
        left = end.aborted ? 0 : left - (performance.now() - from)
      }
    },
  }
}

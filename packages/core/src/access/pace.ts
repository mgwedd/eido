import { setTimeout as pause } from "node:timers/promises"

// How long a search takes says how much it read, and so whether a word stands somewhere its reader is
// given nothing of (ADR 0023). So a search does no work whose length depends on what it leaves out,
// where that can be helped: it asks no model, and leaves out what the rules close before it reads a
// text. What is left of the difference is hidden by answering on a whole step.

/** The time one search takes, or a whole number of these when it has very much to go through. */
const STEP_MS = 2_000
/** How long a search goes on finding more. What it has by then is its answer. */
const SEARCH_MS = 5_500

/**
 * Runs a search and gives its answer on the next whole step. `search` ends with what it has once its
 * signal aborts, after `SEARCH_MS`.
 */
export async function onStep<T>(
  signal: AbortSignal,
  search: (over: AbortSignal) => Promise<T>,
  stepMs = STEP_MS
): Promise<T> {
  const started = performance.now()
  const found = await search(
    AbortSignal.any([signal, AbortSignal.timeout(SEARCH_MS)])
  )
  const spent = performance.now() - started
  await pause(Math.ceil(spent / stepMs) * stepMs - spent, undefined, { signal })
  return found
}

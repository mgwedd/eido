import { THINGS_WRITE_SCRIPTS, ThingsError } from "./runner"
import type { ThingsScriptRunner } from "./runner"

/**
 * The scripts that read a whole list: several Apple events for each item in it. The others read or
 * change one item by its id, which is short, and an approved change must not wait behind a list.
 */
const LIST_SCRIPTS: ReadonlySet<string> = new Set([
  "list-todos",
  "list-deadline",
  "list-projects",
  "list-areas",
  "list-tags",
])

/**
 * How long one list read may run. A list of a few hundred to-dos is thousands of Apple events, more
 * than the 10 s a script gets by default. The session bridge keeps its own 10 s.
 */
export const LIST_TIMEOUT_MS = 45_000
/** The wait for a turn and the read together: under the 60 s the gate's clients and the relay wait. */
export const LIST_BUDGET_MS = 50_000
/** With less than this left, a read is not started. */
const LIST_LEAST_MS = 1_000

const busyError = () =>
  new ThingsError("things_unavailable", "Things is busy with other reads", {
    reason: "busy",
  })

/**
 * Runs one list read at a time, in the order they were asked for. Things answers one Apple event at
 * a time, so two list reads at once only slow each other until both run out of time.
 *
 * Whoever asks for a list that is already being read, or waits to be, gets that same answer. A change
 * ends the sharing: an answer that began before it may not show it, so a later question is asked anew.
 */
export function oneListAtATime(
  run: ThingsScriptRunner,
  now: () => number = Date.now
): ThingsScriptRunner {
  const shared = new Map<string, Promise<string>>()
  const waiting: (() => void)[] = []
  let busy = false

  const turn = (): Promise<void> => {
    if (!busy) {
      busy = true
      return Promise.resolve()
    }
    return new Promise((resolve, reject) => {
      const start = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(start), 1)
        reject(busyError())
      }, LIST_BUDGET_MS)
      waiting.push(start)
    })
  }
  // The turn passes straight to the next in line, so it is never free in between.
  const pass = (): void => {
    const next = waiting.shift()
    if (next === undefined) busy = false
    else next()
  }

  async function readList(
    script: string,
    argv: readonly string[]
  ): Promise<string> {
    const asked = now()
    await turn()
    try {
      const left = LIST_BUDGET_MS - (now() - asked)
      if (left < LIST_LEAST_MS) throw busyError()
      return await run(script, argv, {
        timeoutMs: Math.min(LIST_TIMEOUT_MS, left),
      })
    } finally {
      pass()
    }
  }

  return async (script, argv = [], options) => {
    if (THINGS_WRITE_SCRIPTS.has(script)) {
      shared.clear()
      try {
        return await run(script, argv, options)
      } finally {
        shared.clear()
      }
    }
    if (!LIST_SCRIPTS.has(script)) return run(script, argv, options)
    const key = JSON.stringify([script, ...argv])
    const current = shared.get(key)
    if (current !== undefined) return current
    const reading = readList(script, argv)
    shared.set(key, reading)
    const forget = () => {
      if (shared.get(key) === reading) shared.delete(key)
    }
    reading.then(forget, forget)
    return reading
  }
}

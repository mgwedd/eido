// What `stack heal` (cli.ts) remembers between its runs, in `heal.json` in the stack's run
// directory: how many restarts it has tried and whether the last one is still owed. The file
// outlives the supervisor, and `stack:stop` and a successful start by the owner remove it.
export type HealState = {
  /** Restarts tried since the stack last stayed up for `HEAL_STEADY_MS`. */
  attempts: number
  /** When the last one ended (epoch ms); its start while it runs. */
  at: number
  /** The last restart failed or never finished, so the stack is still owed one. */
  pending: boolean
}

/** The wait after the first, second, third and every later try, so a crash loop does not rebuild every minute. */
export const HEAL_BACKOFF_MS = [1, 2, 5, 15].map((minutes) => minutes * 60_000)

/** Up this long after a restart, and the next crash counts as a first one again. */
export const HEAL_STEADY_MS = 15 * 60_000

export const healBackoffMs = (attempts: number): number =>
  HEAL_BACKOFF_MS[
    Math.min(Math.max(attempts, 1), HEAL_BACKOFF_MS.length) - 1
  ] ?? HEAL_STEADY_MS

/** A file that is there but unreadable (cut short by a full disk) still means a restart is owed. */
export function parseHealState(text: string): HealState {
  const unreadable: HealState = { attempts: 1, at: 0, pending: true }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return unreadable
  }
  if (typeof value !== "object" || value === null) return unreadable
  const { attempts, at, pending } = value as Record<string, unknown>
  return typeof attempts === "number" &&
    Number.isSafeInteger(attempts) &&
    attempts > 0 &&
    typeof at === "number" &&
    Number.isFinite(at) &&
    typeof pending === "boolean"
    ? { attempts, at, pending }
    : unreadable
}

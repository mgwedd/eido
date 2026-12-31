// Time the Mac is awake. A clock on the wall jumps by hours when the lid was closed, and a wait
// measured by it would take a Mac that slept for a version that does not start.
export type Clock = { now: () => number; sleep: (ms: number) => Promise<void> }

/** Longer than anything between two looks at the clock takes; the rest was sleep. */
const MAX_STEP_MS = 15_000

/** `clock` as a stopwatch that stands still while the Mac sleeps, as long as it is looked at often. */
export function awakeClock(clock: Clock): Clock {
  let last = clock.now()
  let awake = 0
  return {
    now: () => {
      const wall = clock.now()
      awake += Math.min(Math.max(wall - last, 0), MAX_STEP_MS)
      last = wall
      return awake
    },
    sleep: (ms) => clock.sleep(ms),
  }
}

/** Asks `done` every `stepMs` until it is true; false after `limitMs` awake. */
export async function waitAwake(
  clock: Clock,
  limitMs: number,
  stepMs: number,
  done: () => Promise<boolean>
): Promise<boolean> {
  const { now, sleep } = awakeClock(clock)
  const start = now()
  for (;;) {
    if (await done()) return true
    if (now() - start >= limitMs) return false
    await sleep(stepMs)
  }
}

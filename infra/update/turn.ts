// What the supervisor does before it starts eido at login: nothing, until an update that was cut
// off by a restart or a power cut is finished. Its runner usually unloads this very process, and
// loads the login agent again: once to have it wait here, and once more when `current` and the
// databases belong together.
import type { Turn } from "./journal.ts"

/** The runner takes its lock well within this time. */
const RUNNER_MS = 10_000
const POLL_MS = 1_000

/** Resolves once eido may start; whether it had to wait, so that another version may be in by now. */
export async function waitForTurn(deps: {
  turn: () => Turn
  recover: () => void
  sleep: (ms: number) => Promise<void>
  log: (line: string) => void
}): Promise<boolean> {
  let waiting = false
  let waited = false
  for (;;) {
    const turn = deps.turn()
    if (turn === "go") return waited
    waited = true
    if (turn === "recover") {
      deps.log("update: an update was cut off; finishing it before eido starts")
      deps.recover()
      await deps.sleep(RUNNER_MS)
      continue
    }
    if (!waiting) deps.log("update: waiting until eido may start")
    waiting = true
    await deps.sleep(POLL_MS)
  }
}

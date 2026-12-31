// What a start, the terminal and the supervisor read of an update: which version is installed,
// whether an update runs or was cut off, and so whether eido may be started now.
import { lockHeld } from "./databases.ts"
import { installedVersion, readText } from "./files.ts"
import { parseHistory, type History } from "./history.ts"
import {
  parseJournal,
  turnOf,
  type Journal,
  type Phase,
  type Turn,
} from "./journal.ts"
import type { AppLayout } from "./layout.ts"

export type UpdateState = {
  current: string | undefined
  /** The update that runs or was cut off; undefined once its end is in the history. */
  journal: Journal | undefined
  history: History
  /** The last update has ended, and what it leaves behind is still to be removed (`tidied`). */
  leftover: boolean
  /** A runner is alive. */
  running: boolean
  turn: Turn
}

/** Whether an update in this phase is past leaving the version that runs alone. */
export const isReplacing = (phase: Phase | undefined): boolean =>
  phase !== undefined && phase !== "getting" && phase !== "building"

/** Throws when `app/` cannot be trusted or the journal cannot be read: then nothing may start. */
export function readUpdateState(
  layout: AppLayout,
  uid: number,
  now: number
): UpdateState {
  const current = installedVersion(layout, uid)
  // The lock is asked first: a runner that ends in between has already written its end.
  const running = lockHeld(layout.lock)
  const text = readText(layout.journal)
  const history = parseHistory(readText(layout.history))
  const journal = text === undefined ? undefined : parseJournal(text)
  return {
    current,
    journal: journal?.id === history.ended ? undefined : journal,
    history,
    leftover: journal !== undefined && journal.id === history.ended,
    running,
    turn: turnOf({ journal, ended: history.ended, current, running, now }),
  }
}

const POLL_MS = 250

/**
 * Has what the last update left behind removed, which a cut in its last seconds can leave to do:
 * its journal would keep every later one from starting. False when that takes longer than `limitMs`.
 */
export async function tidied(
  deps: {
    state: () => Pick<UpdateState, "leftover" | "running">
    startRunner: () => unknown
    now: () => number
    sleep: (ms: number) => Promise<void>
  },
  limitMs: number
): Promise<boolean> {
  const until = deps.now() + limitMs
  let started = false
  for (;;) {
    const { leftover, running } = deps.state()
    if (!leftover) return true
    if (deps.now() >= until) return false
    // Its own runner may still be at it.
    if (!running && !started) {
      started = true
      deps.startRunner()
    }
    await deps.sleep(POLL_MS)
  }
}

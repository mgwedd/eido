// What a start, the terminal and the supervisor read of an update: which version is installed,
// whether an update runs or was cut off, and so whether eido may be started now.
import { lockHeld } from "./databases.ts"
import { installedVersion, readText } from "./files.ts"
import { parseHistory, type History } from "./history.ts"
import { parseJournal, turnOf, type Journal, type Turn } from "./journal.ts"
import type { AppLayout } from "./layout.ts"

export type UpdateState = {
  current: string | undefined
  /** The update that runs or was cut off; undefined once its end is in the history. */
  journal: Journal | undefined
  history: History
  /** A runner is alive. */
  running: boolean
  turn: Turn
}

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
    running,
    turn: turnOf({ journal, ended: history.ended, current, running, now }),
  }
}

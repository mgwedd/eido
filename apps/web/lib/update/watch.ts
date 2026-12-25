import type { StackUpdate } from "@eido/schemas"
import type { UpdateLast, UpdateRun } from "@/lib/update/update"

// Following an update from the page that approved it. eido stops answering for about a minute on
// the way, so what is on screen comes from the last answer, and a gap is part of the plan.

export type Watch =
  | { kind: "none" }
  /** Signed, and the Mac has not said yet that it started. */
  | { kind: "asked"; lastAt: string | undefined; reads: number }
  /** `run` is missing when the page was opened during the gap. */
  | { kind: "running"; run?: UpdateRun; lastAt: string | undefined }
  /** How it ended stays on screen for this visit, also once it is marked as seen. */
  | { kind: "ended"; last: UpdateLast }

/** Answers without a run before a signed update counts as one that never started. */
const ASKED_READS = 12

export const asked = (update: StackUpdate): Watch => ({
  kind: "asked",
  lastAt: update.last?.at,
  reads: 0,
})

/** What an answer of the Mac makes of what was being followed, and whether to load the new app. */
export function takeAnswer(
  watch: Watch,
  update: StackUpdate
): { watch: Watch; reload: boolean } {
  const { run, last } = update
  if (run !== undefined)
    return { watch: { kind: "running", run, lastAt: last?.at }, reload: false }
  if (watch.kind === "asked" || watch.kind === "running") {
    if (last !== undefined && last.at !== watch.lastAt)
      return {
        watch: { kind: "ended", last },
        reload: last.result === "installed",
      }
    if (watch.kind === "running" || watch.reads + 1 >= ASKED_READS)
      return { watch: { kind: "none" }, reload: false }
    return { watch: { ...watch, reads: watch.reads + 1 }, reload: false }
  }
  if (last !== undefined && !last.seen)
    return { watch: { kind: "ended", last }, reload: false }
  return { watch, reload: false }
}

/**
 * How the last update ended, while that is worth showing: until this visit is over, and one that is
 * stuck for as long as it is.
 */
export function endingOf(
  watch: Watch,
  update: StackUpdate
): UpdateLast | undefined {
  if (watch.kind === "ended") return watch.last
  return update.last?.result === "stuck" ? update.last : undefined
}

/** Reads soon after the last one at first, and at least every 10 s while eido is away. */
export const followDelay = (tries: number): number =>
  Math.min(10_000, Math.round(2_000 * 1.2 ** tries))

/** Longer away than this is not the plan any more. */
export const LONG_AWAY_MS = 5 * 60_000

const KEY = "eido.update-running"
const FORGET_MS = 30 * 60_000

/**
 * Remembers in this tab that an update runs, so a page loaded during the gap says that instead of
 * that eido is broken. The browser may refuse storage; then the card only knows less.
 */
export function rememberRun(now: number): void {
  try {
    sessionStorage.setItem(KEY, String(now))
  } catch {
    // Nothing to remember it in.
  }
}

export function forgetRun(): void {
  try {
    sessionStorage.removeItem(KEY)
  } catch {
    // Nothing was remembered.
  }
}

/** Whether this tab follows an update now. */
export const updateRuns = (): boolean =>
  remembered(Date.now()).kind === "running"

let followers = 0
const followListeners = new Set<() => void>()
const setFollowers = (count: number) => {
  followers = count
  for (const listener of followListeners) listener()
}

/** A card on this page follows an update, and loads the new app itself. Returns what ends that. */
export function followHere(): () => void {
  setFollowers(followers + 1)
  return () => setFollowers(followers - 1)
}

export const updateFollowed = (): boolean => followers > 0

export function subscribeFollowed(listener: () => void): () => void {
  followListeners.add(listener)
  return () => followListeners.delete(listener)
}

/** The watch a freshly loaded page starts with. */
export function remembered(now: number): Watch {
  try {
    const at = Number(sessionStorage.getItem(KEY) ?? Number.NaN)
    return now - at < FORGET_MS
      ? { kind: "running", lastAt: undefined }
      : { kind: "none" }
  } catch {
    return { kind: "none" }
  }
}

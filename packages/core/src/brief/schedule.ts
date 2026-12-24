import type { DatabaseSync } from "node:sqlite"
import { generateBrief } from "./generate"
import { localParts, parseTime } from "@eido/schemas"
import { getBrief } from "./store"
import type { BriefConfig } from "./types"

export const BRIEF_TICK_MS = 60_000
/** A longer gap between two ticks means the Mac slept. */
export const BRIEF_WAKE_GAP_MS = 3 * 60_000
/** The longest a brief waits for the syncs after a start or a wake. */
export const BRIEF_HOLD_MS = 10 * 60_000

export type BriefSchedulerDeps = {
  now?: () => Date
  /** Defaults to `setInterval`; a test passes a clock it drives itself. */
  setTicker?: (tick: () => void, ms: number) => () => void
  /**
   * Whether the syncs a brief is built from have run since `since`. Asked after a start or a wake;
   * without it a brief is made as soon as it is due.
   */
  inputsReady?: (since: Date) => Promise<boolean>
  /** Runs right before a brief is made, to read what is quick to read again. */
  beforeBrief?: () => Promise<void>
  onError?: (error: unknown) => void
}

export type BriefScheduler = {
  stop(): void
  /** Resolves once the tick in flight, if any, has settled. */
  whenIdle(): Promise<void>
}

function defaultTicker(tick: () => void, ms: number): () => void {
  const timer = setInterval(tick, ms)
  timer.unref()
  return () => clearInterval(timer)
}

/**
 * Generates today's brief once the local clock has passed the configured time. A tick runs at
 * startup, so a brief missed while the process was down is made after it starts (when it is past the
 * time), and again every minute. After a start, or a gap between ticks that means the Mac slept,
 * the brief waits until its inputs have caught up, for at most `BRIEF_HOLD_MS`: it is made once a
 * day, so one made before the first sync would hold yesterday's facts until tomorrow. A brief
 * already stored for the date is left alone.
 */
export function scheduleBrief(
  db: DatabaseSync,
  getConfig: () => Promise<BriefConfig> | BriefConfig,
  deps: BriefSchedulerDeps = {}
): BriefScheduler {
  const now = deps.now ?? ((): Date => new Date())
  let inFlight: Promise<void> | undefined
  let lastTick = now().getTime()
  /** The start or wake the inputs have not caught up with yet: when it was seen, and since when a sync counts. */
  let waiting: { from: number; since: Date } | undefined =
    deps.inputsReady === undefined
      ? undefined
      : { from: lastTick, since: new Date(lastTick) }
  const caughtUp = async (at: Date): Promise<boolean> => {
    const wait = waiting
    if (wait === undefined || deps.inputsReady === undefined) return true
    const held = at.getTime() - wait.from
    if (held < BRIEF_HOLD_MS && !(await deps.inputsReady(wait.since)))
      return false
    // A wake seen while the inputs were read starts a wait of its own.
    if (waiting !== wait) return false
    waiting = undefined
    return true
  }
  const tick = async (): Promise<void> => {
    try {
      const cfg = await getConfig()
      const at = now()
      const local = localParts(at, cfg.timezone)
      if (local.minutes < parseTime(cfg.time)) return
      if (getBrief(db, local.date) !== undefined) return
      if (!(await caughtUp(at))) return
      await deps.beforeBrief?.()
      await generateBrief(db, at, cfg)
    } catch (error) {
      deps.onError?.(error)
    }
  }
  const run = (): void => {
    const at = now().getTime()
    // Counted from the longest gap a running Mac leaves, so a sync that ended just before the
    // sleep is not taken for one after it.
    if (deps.inputsReady !== undefined && at - lastTick > BRIEF_WAKE_GAP_MS)
      waiting = { from: at, since: new Date(lastTick + BRIEF_WAKE_GAP_MS) }
    lastTick = at
    if (inFlight !== undefined) return
    const started = tick()
    inFlight = started
    void started.then(() => {
      if (inFlight === started) inFlight = undefined
    })
  }
  const stopTicker = (deps.setTicker ?? defaultTicker)(run, BRIEF_TICK_MS)
  run()
  return {
    stop: stopTicker,
    whenIdle: async () => {
      await inFlight
    },
  }
}

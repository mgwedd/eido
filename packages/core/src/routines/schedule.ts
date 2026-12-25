import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import { endedBy, lastRun, localParts, parseSlot } from "@eido/schemas"
import type { GateRoutine, GateRoutineInForce } from "@eido/schemas"
import { billEvents, createMailReader, mailEvents } from "./events"
import type { MailReader } from "./events"
import { routinesInForce } from "./list"
import { carryOn, laterToday } from "./run"
import type { RunDeps } from "./run"
import { isDown } from "./steps"
import {
  countBusy,
  countRuns,
  dropOlder,
  endedByMail,
  inTransaction,
  insertRun,
  newestDate,
  openRuns,
  skipRun,
  standingOf,
  toldSince,
  writeTold,
  writeWatch,
} from "./store"
import type { Run } from "./store"
import type { RoutineGate } from "./types"

export const ROUTINE_TICK_MS = 60_000
/** A longer gap between two ticks means the Mac slept. */
const WAKE_GAP_MS = 3 * 60_000
/** The longest a routine that reads waits for the syncs after a start or a wake. */
export const HOLD_MS = 10 * 60_000
/** A run that begins later than this after its time was missed. */
const LATE_MS = 15 * 60_000
/** How often mail or bills may start one routine in a day. */
const RUNS_A_DAY = 20
const dayBefore = (now: Date): Date => new Date(now.getTime() - 86_400_000)

export interface RoutineSchedulerDeps extends Omit<
  RunDeps,
  "db" | "inForce" | "timezone" | "signal" | "now" | "onError"
> {
  /** The owner's time zone, asked every time. */
  timezone: () => Promise<string>
  /** The owner's own mail addresses, in lower case. */
  own: () => ReadonlySet<string>
  now?: () => Date
  /** Defaults to `setInterval`; a test passes a clock it drives itself. */
  setTicker?: (tick: () => void, ms: number) => () => void
  /**
   * Whether the syncs a routine reads from have run since `since`. Asked after a start or a wake;
   * without it a routine that reads runs as soon as it is due.
   */
  inputsReady?: (since: Date) => Promise<boolean>
  /** Runs right before a routine that reads, to read what is quick to read again. */
  beforeReading?: () => Promise<void>
  onError?: (error: unknown) => void
}

export interface RoutineScheduler {
  stop: () => void
  /** Resolves once the tick in flight, if any, has settled. */
  whenIdle: () => Promise<void>
}

function defaultTicker(tick: () => void, ms: number): () => void {
  const timer = setInterval(tick, ms)
  timer.unref()
  return () => clearInterval(timer)
}

const makesBrief = ({ steps }: GateRoutine): boolean =>
  steps.some((step) => step.do === "brief")

/** Whether a routine reads what the syncs brought in. The owner's own words need nothing. */
const reads = ({ steps }: GateRoutine): boolean =>
  steps.some(({ do: what }) => what !== "email" && what !== "todo")

/** Whether it has to wait for the syncs: it reads, or a mail that they bring may have ended it. */
const needsInputs = (routine: GateRoutine): boolean =>
  routine.ends?.type === "mail" || reads(routine)

/** Whether a mail ended the routine before a run at a set time began. A mail that starts a run may end it too. */
const endedMeanwhile = (
  db: DatabaseSync,
  entry: GateRoutineInForce,
  { slot, results }: Run
): boolean =>
  parseSlot(slot).type === "time" &&
  results.size === 0 &&
  endedByMail(db, entry)

/** Writes down the run of a routine with a time, when one is due. */
async function startTimed(
  db: DatabaseSync,
  entry: GateRoutineInForce,
  timezone: string,
  now: Date
): Promise<void> {
  const { routine } = entry
  const { when } = routine
  if (when.type !== "time") return
  const due = lastRun(when, timezone, now, standingOf(db, entry).begins)
  if (due === undefined) return
  // By date and not by instant: neither a clock that is put back nor a trip west makes a second one.
  const newest = newestDate(db, routine.id, now)
  if (newest !== undefined && newest >= due.date) return
  const runs = countRuns(db, routine.id, new Date(entry.since))
  if (endedBy(routine, { date: due.date, runs }) !== undefined) return
  const late = now.getTime() - due.at.getTime() > LATE_MS
  const skipped =
    late &&
    (when.missed === "skip" ||
      (makesBrief(routine) &&
        laterToday(routine, due.date, localParts(now, timezone).date)))
  await inTransaction(db, () => {
    dropOlder(db, routine.id, due.date)
    insertRun(db, {
      routine,
      slot: due.date,
      at: now,
      state: skipped ? "skipped" : "running",
      late: late && !skipped,
    })
  })
}

/**
 * Writes down a run for each mail or bill that starts a routine now, oldest first. Answers with the
 * first one that is too many for the day, if any: it and those after it have no run yet, so they
 * are found again until they do.
 */
async function startEvents(
  db: DatabaseSync,
  reader: MailReader,
  entry: GateRoutineInForce,
  timezone: string,
  now: Date
): Promise<string | undefined> {
  const { routine } = entry
  const { when, ends } = routine
  const { date } = localParts(now, timezone)
  const ended = (): boolean => {
    const runs = countRuns(db, routine.id, new Date(entry.since))
    return endedBy(routine, { date, runs }) !== undefined
  }
  // What comes after its end is not kept to look at again.
  if (ended()) return undefined
  const { begins, ...before } = standingOf(db, entry)
  const looks = when.type === "mail" || ends?.type === "mail"
  const times = { routine, since: begins, endsSince: new Date(entry.endsSince) }
  const mail = looks ? mailEvents(db, reader, times, now) : undefined
  const slots = [
    ...(mail?.slots ?? []),
    ...billEvents(db, times, timezone, now),
  ]
  const { watch } = mail ?? {}
  const moved = watch !== undefined && !isDeepStrictEqual(watch, before)
  if (slots.length === 0 && !moved) return undefined
  return inTransaction(db, () => {
    if (watch !== undefined)
      writeWatch(db, routine.id, begins.toISOString(), watch)
    for (const slot of slots) {
      if (ended()) return undefined
      if (countBusy(db, routine.id, dayBefore(now)) >= RUNS_A_DAY) return slot
      insertRun(db, { routine, slot, at: now, state: "running" })
    }
    return undefined
  })
}

/** Tells the owner, once in a day, that more came than a routine may run for. */
async function tellLimit(
  db: DatabaseSync,
  gate: Pick<RoutineGate, "alert">,
  entry: GateRoutineInForce,
  slot: string,
  now: Date,
  onError: (error: unknown) => void
): Promise<void> {
  const { id } = entry.routine
  if (toldSince(db, id, dayBefore(now))) return
  try {
    await gate.alert(id, { slot, about: "not_run" })
  } catch (error) {
    if (isDown(error)) return
    onError(error)
  }
  await writeTold(db, id, standingOf(db, entry).begins, now)
}

/**
 * Notes when a routine had its last date or its last run. The owner may give it another end later,
 * and what came in between is then known to have come while it had ended.
 */
async function noteEnd(
  db: DatabaseSync,
  entry: GateRoutineInForce,
  timezone: string,
  now: Date
): Promise<void> {
  const { routine } = entry
  const { begins, scanned, endedAt } = standingOf(db, entry)
  if (endedAt !== undefined) return
  const { date } = localParts(now, timezone)
  const runs = countRuns(db, routine.id, new Date(entry.since))
  if (endedBy(routine, { date, runs }) === undefined) return
  await inTransaction(db, () => {
    writeWatch(db, routine.id, begins.toISOString(), {
      scanned,
      endedAt: now.toISOString(),
    })
  })
}

/**
 * Runs the owner's routines (ADR 0026), the morning brief among them. A tick runs at the start and
 * every minute. It first writes down each run that has come due, so that a run is made once
 * whatever happens after, and then goes on with every run that is not finished. Of the times that
 * passed while the Mac was asleep or off, only the last is made up for, or none, as the routine says.
 * After a start, or a gap between ticks that means the Mac slept, a routine that reads waits until
 * its inputs have caught up, for at most `HOLD_MS`.
 */
export function scheduleRoutines(
  db: DatabaseSync,
  deps: RoutineSchedulerDeps
): RoutineScheduler {
  const { gate, timezone: timezoneOf, inputsReady, beforeReading } = deps
  const now = deps.now ?? ((): Date => new Date())
  const onError = deps.onError ?? ((): void => undefined)
  const reader = createMailReader(db, deps.own)
  const stopping = new AbortController()
  let inFlight: Promise<void> | undefined
  let lastTick = now().getTime()
  /** The start or wake the inputs have not caught up with yet: when it was seen, and since when a sync counts. */
  let waiting: { from: number; since: Date } | undefined =
    inputsReady === undefined
      ? undefined
      : { from: lastTick, since: new Date(lastTick) }

  const caughtUp = async (at: Date): Promise<boolean> => {
    const wait = waiting
    if (wait === undefined || inputsReady === undefined) return true
    const held = at.getTime() - wait.from
    if (held < HOLD_MS && !(await inputsReady(wait.since))) return false
    // A wake seen while the inputs were read starts a wait of its own.
    if (waiting !== wait) return false
    waiting = undefined
    return true
  }

  const start = async (
    entry: GateRoutineInForce,
    timezone: string,
    at: Date
  ): Promise<void> => {
    if (!entry.routine.on || endedByMail(db, entry)) return
    const tooMany = await startEvents(db, reader, entry, timezone, at)
    if (tooMany !== undefined)
      await tellLimit(db, gate, entry, tooMany, at, onError)
    if (endedByMail(db, entry)) return
    await startTimed(db, entry, timezone, at)
    await noteEnd(db, entry, timezone, at)
  }

  const tick = async (): Promise<void> => {
    const timezone = await timezoneOf()
    const at = now()
    const inForce = await routinesInForce(db, gate)
    for (const entry of inForce.routines)
      try {
        await start(entry, timezone, at)
      } catch (error) {
        onError(error)
      }
    // The brief has a time the owner waits for, and takes no model.
    const runs = openRuns(db).sort(
      (a, b) => Number(makesBrief(b.routine)) - Number(makesBrief(a.routine))
    )
    let ready: boolean | undefined
    let refreshed = false
    for (const run of runs) {
      const { routine, slot } = run
      if (stopping.signal.aborted) return
      try {
        if (needsInputs(routine)) {
          ready ??= await caughtUp(at)
          if (!ready) continue
        }
        // The mail that came with the wake may have ended the routine since this was written down.
        const entry = inForce.routines.find(
          (one) => one.routine.id === routine.id
        )
        if (entry !== undefined && endedMeanwhile(db, entry, run)) {
          await skipRun(db, routine.id, slot)
          continue
        }
        if (reads(routine) && !refreshed) {
          refreshed = true
          await beforeReading?.()
        }
        await carryOn(run, {
          ...deps,
          db,
          now,
          onError,
          timezone,
          signal: stopping.signal,
          inForce: () => routinesInForce(db, gate),
        })
      } catch (error) {
        onError(error)
      }
    }
  }

  const run = (): void => {
    const at = now().getTime()
    // Counted from the longest gap a running Mac leaves, so a sync that ended just before the
    // sleep is not taken for one after it.
    if (inputsReady !== undefined && at - lastTick > WAKE_GAP_MS)
      waiting = { from: at, since: new Date(lastTick + WAKE_GAP_MS) }
    lastTick = at
    if (inFlight !== undefined) return
    const started = tick().catch(onError)
    inFlight = started
    void started.then(() => {
      if (inFlight === started) inFlight = undefined
    })
  }
  const stopTicker = (deps.setTicker ?? defaultTicker)(run, ROUTINE_TICK_MS)
  run()
  return {
    stop: () => {
      stopTicker()
      stopping.abort()
    },
    whenIdle: async () => {
      await inFlight
    },
  }
}

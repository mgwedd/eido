import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import {
  addDays,
  endedBy,
  localInstant,
  localParts,
  parseSlot,
} from "@eido/schemas"
import type {
  GateRoutine,
  GateRoutineInForce,
  GateRoutineStep,
} from "@eido/schemas"
import {
  billEvents,
  missedBills,
  bringerReader,
  createMailReader,
  mailEvents,
  takeTurns,
} from "./events"
import type { MailReader } from "./events"
import { routinesInForce } from "./list"
import { carryOn, dueRun, laterToday, needsModel } from "./run"
import type { RunDeps } from "./run"
import { isDown } from "./steps"
import {
  busySlots,
  countRuns,
  datePassed,
  endedByMail,
  inTransaction,
  insertRun,
  letGo,
  noteGoesOn,
  openRuns,
  outOfDate,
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
const dayBefore = (now: Date): Date => new Date(now.getTime() - 86_400_000)

export interface RoutineSchedulerDeps extends Omit<
  RunDeps,
  "db" | "inForce" | "timezone" | "usesModel" | "signal" | "now" | "onError"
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
  /** Runs right before each run that reads, to read what is quick to read again. */
  beforeReading?: () => Promise<void>
  onError?: (error: unknown) => void
}

export interface RoutineScheduler {
  stop: () => void
  /** Resolves once every tick in flight has settled, the work with the model too. */
  whenIdle: () => Promise<void>
}

function defaultTicker(tick: () => void, ms: number): () => void {
  const timer = setInterval(tick, ms)
  timer.unref()
  return () => clearInterval(timer)
}

const makesBrief = ({ steps }: GateRoutine): boolean =>
  steps.some((step) => step.do === "brief")

const stepsLeft = ({ routine, results }: Run): GateRoutineStep[] =>
  routine.steps.filter((_step, place) => !results.has(place))

/** Whether a step reads what the syncs brought in. The owner's own words need nothing. */
const reads = ({ do: what }: GateRoutineStep): boolean =>
  what !== "email" && what !== "todo"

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
  const due = dueRun(db, entry, timezone, now)
  // By date and not by instant: neither a clock that is put back nor a trip west makes a second one.
  if (due === undefined || datePassed(db, routine.id, due.date, now)) return
  const late = now.getTime() - due.at.getTime() > LATE_MS
  const leftOut =
    late && when.missed === "skip"
      ? "asleep"
      : late &&
          makesBrief(routine) &&
          laterToday(routine, due.date, localParts(now, timezone).date)
        ? "newer"
        : undefined
  const run = { routine, slot: due.date, at: now }
  await inTransaction(db, () =>
    insertRun(
      db,
      leftOut === undefined
        ? { ...run, state: "running", late }
        : { ...run, state: "skipped", leftOut }
    )
  )
}

/**
 * Writes down a run for each mail or bill that starts a routine now, and that a bill was left out
 * once it is past due. Answers with the first one that
 * is too many for the day, if any: it and the others have no run yet, so they are found again until
 * they do.
 */
async function startEvents(
  db: DatabaseSync,
  reader: MailReader,
  broughtBy: ReturnType<typeof bringerReader>,
  entry: GateRoutineInForce,
  timezone: string,
  now: Date
): Promise<string | undefined> {
  const { routine } = entry
  const { when, ends } = routine
  const { id } = routine
  /** Whether the routine had ended for what came then. */
  const over = (at: Date, runs: number): boolean =>
    endedBy(routine, { date: localParts(at, timezone).date, runs }) !==
    undefined
  const ran = countRuns(db, entry)
  // The day after its last one is for what came before that was over and is only found now. What
  // comes later is not kept to look at again.
  if (over(dayBefore(now), ran)) return undefined
  const { begins, ...before } = standingOf(db, entry)
  const looks = when.type === "mail" || ends?.type === "mail"
  const times = { routine, since: begins, endsSince: new Date(entry.endsSince) }
  const mail = looks ? mailEvents(db, reader, times, now) : undefined
  const events = [
    ...(mail?.events ?? []),
    ...billEvents(db, times, timezone, now),
  ].filter(({ at }) => !over(at, ran))
  const missed = missedBills(db, times, timezone, now).filter(
    ({ at }) => !over(at, ran)
  )
  const { watch } = mail ?? {}
  const moved = watch !== undefined && !isDeepStrictEqual(watch, before)
  if (events.length === 0 && missed.length === 0 && !moved) return undefined
  return inTransaction(db, () => {
    if (watch !== undefined) writeWatch(db, id, begins.toISOString(), watch)
    for (const { slot } of missed)
      insertRun(db, {
        routine,
        slot,
        at: now,
        state: "skipped",
        leftOut: "overdue",
      })
    const today = broughtBy(busySlots(db, id, dayBefore(now), now))
    const room = ends?.type === "runs" ? ends.runs - ran : undefined
    const taken = takeTurns(events, today, room)
    for (const { slot } of taken)
      insertRun(db, { routine, slot, at: now, state: "running" })
    return taken.length === room
      ? undefined
      : events.find((event) => !taken.includes(event))?.slot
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
  if (toldSince(db, id, dayBefore(now), now)) return
  try {
    await gate.alert(id, { slot, about: "more" })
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
  const { begins, scanned, endedAt, gap } = standingOf(db, entry)
  if (endedAt !== undefined) return
  const { date } = localParts(now, timezone)
  const by = endedBy(routine, { date, runs: countRuns(db, entry) })
  if (by === undefined) return
  const { ends } = routine
  const over =
    by === "date" && ends?.type === "date"
      ? localInstant(addDays(ends.date, 1), "00:00", timezone)
      : undefined
  await inTransaction(db, () =>
    writeWatch(db, routine.id, gap?.to ?? begins.toISOString(), {
      scanned,
      endedAt: now.toISOString(),
      ...(over === undefined ? {} : { gap: { from: over.toISOString() } }),
    })
  )
}

/**
 * Runs the owner's routines (ADR 0026), the morning brief among them. A tick runs at the start and
 * every minute. It first writes down each run that has come due, so that a run is made once
 * whatever happens after, and then goes on with every run that is not finished. Those that wait for
 * the model go one at a time and keep nothing else waiting: a run is with one lane or the other by
 * the step it has come to. Of the times that passed while the Mac was asleep or off, only the last
 * is made up for, or none, as the routine says.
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
  const broughtBy = bringerReader(db, deps.own)
  const stopping = new AbortController()
  const ticks = new Set<Promise<void>>()
  let lastTick = now().getTime()
  /** The start or wake the inputs have not caught up with yet: when it was seen, and since when a sync counts. */
  let waiting: { from: number; since: Date } | undefined =
    inputsReady === undefined
      ? undefined
      : { from: lastTick, since: new Date(lastTick) }
  /** The routines and the time zone as the last tick found them. */
  let found:
    { routines: readonly GateRoutineInForce[]; timezone: string } | undefined
  /** The runs that are being worked on. Each has one worker. */
  const held = new Set<string>()

  /** Sees that the Mac slept, or that its clock was put back, since it was last looked at. */
  const look = (at: number): void => {
    if (inputsReady !== undefined) {
      // Counted from the longest gap a running Mac leaves, so a sync that ended just before the
      // sleep is not taken for one after it.
      if (at - lastTick > WAKE_GAP_MS)
        waiting = { from: at, since: new Date(lastTick + WAKE_GAP_MS) }
      else if (waiting !== undefined && at < waiting.from)
        waiting = { from: at, since: new Date(at) }
    }
    lastTick = at
  }

  const caughtUp = async (at: Date): Promise<boolean> => {
    look(at.getTime())
    const wait = waiting
    if (wait === undefined || inputsReady === undefined) return true
    const waited = at.getTime() - wait.from
    if (waited < HOLD_MS && !(await inputsReady(wait.since))) return false
    // A wake seen while the inputs were read starts a wait of its own.
    if (waiting !== undefined && waiting !== wait) return false
    waiting = undefined
    return true
  }

  /** `work` for a tick, unless that of an earlier tick still goes on. */
  const oneAtATime = (work: () => Promise<void>): (() => Promise<void>) => {
    let busy = false
    return async () => {
      if (busy) return
      busy = true
      try {
        await work()
      } catch (error) {
        onError(error)
      } finally {
        busy = false
      }
    }
  }

  const start = async (
    entry: GateRoutineInForce,
    timezone: string,
    at: Date
  ): Promise<void> => {
    if (!entry.routine.on || endedByMail(db, entry)) return
    await noteGoesOn(db, entry)
    const tooMany = await startEvents(
      db,
      reader,
      broughtBy,
      entry,
      timezone,
      at
    )
    if (tooMany !== undefined)
      await tellLimit(db, gate, entry, tooMany, at, onError)
    if (endedByMail(db, entry)) return
    await startTimed(db, entry, timezone, at)
    await noteEnd(db, entry, timezone, at)
  }

  const writeDown = oneAtATime(async () => {
    const timezone = await timezoneOf()
    const at = now()
    const { routines } = await routinesInForce(db, gate)
    found = { routines, timezone }
    for (const entry of routines)
      try {
        await start(entry, timezone, at)
      } catch (error) {
        onError(error)
      }
  })

  /** Whether a run has come to a step that needs the model. */
  const waitsForModel = (run: Run): boolean => {
    const [step] = stepsLeft(run)
    return step !== undefined && needsModel(step)
  }

  /** Goes on with every open run that needs the model now, or every other one, one after the other. */
  const goOn = (usesModel: boolean): (() => Promise<void>) =>
    oneAtATime(async () => {
      const tried = new Set<string>()
      const nameOf = ({ routine, slot }: Run): string => `${routine.id} ${slot}`
      // Looked up each time: the other lane and the clock went on meanwhile.
      const next = (): Run | undefined =>
        openRuns(db)
          // The brief has a time the owner waits for.
          .sort(
            (a, b) =>
              Number(makesBrief(b.routine)) - Number(makesBrief(a.routine))
          )
          .find(
            (run) =>
              !tried.has(nameOf(run)) &&
              !held.has(nameOf(run)) &&
              waitsForModel(run) === usesModel
          )

      const work = async (run: Run): Promise<void> => {
        if (found === undefined) return
        const { routines, timezone } = found
        const { routine, slot } = run
        const left = stepsLeft(run)
        let { results } = run
        if (left.length > 0 && outOfDate(db, run, now())) {
          const why = waitsForModel(run) ? "model" : "passed"
          const all = await letGo(db, run, why)
          if (all === undefined) return
          results = all
        } else if (left.length > 0) {
          const reading = left.some(reads)
          // It reads, or a mail that the syncs bring may have ended it.
          if (
            (reading || routine.ends?.type === "mail") &&
            !(await caughtUp(now()))
          )
            return
          // The mail that came with the wake may have ended the routine since this was written down.
          const entry = routines.find((one) => one.routine.id === routine.id)
          if (entry !== undefined && endedMeanwhile(db, entry, run)) {
            await skipRun(db, routine.id, slot, "ended")
            return
          }
          if (reading) await beforeReading?.()
        }
        await carryOn(
          { ...run, results },
          {
            ...deps,
            db,
            now,
            onError,
            timezone,
            usesModel,
            signal: stopping.signal,
            inForce: () => routinesInForce(db, gate),
          }
        )
      }

      for (
        let run = next();
        run !== undefined && !stopping.signal.aborted;
        run = next()
      ) {
        const name = nameOf(run)
        tried.add(name)
        held.add(name)
        try {
          await work(run)
        } catch (error) {
          onError(error)
        } finally {
          held.delete(name)
        }
      }
    })
  const withoutModel = goOn(false)
  const withModel = goOn(true)

  const run = (): void => {
    look(now().getTime())
    const tick = writeDown().then(withoutModel).then(withModel)
    ticks.add(tick)
    void tick.then(() => ticks.delete(tick))
  }
  const stopTicker = (deps.setTicker ?? defaultTicker)(run, ROUTINE_TICK_MS)
  run()
  return {
    stop: () => {
      stopTicker()
      stopping.abort()
    },
    whenIdle: async () => {
      while (ticks.size > 0) await Promise.all(ticks)
    },
  }
}

import type { GateRoutine, GateRoutineWhen } from "../generated/types"
import {
  LAST_ZONE,
  addDays,
  daysBetween,
  localInstant,
  localParts,
  monthLength,
} from "../local-time"

// When a routine runs (ADR 0026). A run belongs to a local date, not to an instant: a routine runs at
// most once on one date, so neither a changed clock, nor a new time zone, nor a later time picked on
// the same day makes it run twice. Core, the gate and the card all ask here.

type TimeWhen = Extract<GateRoutineWhen, { type: "time" }>

/** One run of a routine that has a time. */
export type RoutineRun = { date: string; at: Date }

/** Monday 1 to Sunday 7. 1970-01-01 was a Thursday. */
const weekday = (date: string): number =>
  ((((daysBetween("1970-01-01", date) + 3) % 7) + 7) % 7) + 1

const months = (date: string): number =>
  Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7))

/** Whether a routine with a time runs on this local date. */
export function runsOn(when: TimeWhen, date: string): boolean {
  const { from, repeat } = when
  if (from !== undefined && date < from) return false
  const start = from ?? date
  if (repeat.every === "week") {
    const monday = (day: string) => addDays(day, 1 - weekday(day))
    return (
      repeat.days.includes(weekday(date)) &&
      (daysBetween(monday(start), monday(date)) / 7) % repeat.step === 0
    )
  }
  return (
    Number(date.slice(8)) === Math.min(repeat.day, monthLength(date)) &&
    (months(date) - months(start)) % repeat.step === 0
  )
}

/** The longest a routine can go between two runs: every twelfth month. */
const LONGEST_GAP_DAYS = 12 * 31

/**
 * The last run whose time has come by `now` and not before `since`, or undefined. `until` is the
 * last date the routine has.
 */
export function lastRun(
  when: TimeWhen,
  timezone: string,
  now: Date,
  since: Date,
  until?: string
): RoutineRun | undefined {
  const first = localParts(since, timezone).date
  const today = localParts(now, timezone).date
  let date = until !== undefined && until < today ? until : today
  for (let days = 0; days <= LONGEST_GAP_DAYS && date >= first; days += 1) {
    if (runsOn(when, date)) {
      const at = localInstant(date, when.time, timezone)
      if (at.getTime() < since.getTime()) return undefined
      if (at.getTime() <= now.getTime()) return { date, at }
    }
    date = addDays(date, -1)
  }
  return undefined
}

/**
 * The last date whose time has come in every time zone, up to `until`. The gate does not know the owner's zone: a
 * run for an earlier date than this one is out of date wherever they are.
 */
export const dueEverywhere = (
  when: TimeWhen,
  now: Date,
  until?: string
): string | undefined => lastRun(when, LAST_ZONE, now, new Date(0), until)?.date

/** The next run after `now`. */
export function nextRun(
  when: TimeWhen,
  timezone: string,
  now: Date
): RoutineRun | undefined {
  const today = localParts(now, timezone).date
  let date = when.from !== undefined && when.from > today ? when.from : today
  for (let days = 0; days <= LONGEST_GAP_DAYS + 1; days += 1) {
    if (runsOn(when, date)) {
      const at = localInstant(date, when.time, timezone)
      if (at.getTime() > now.getTime()) return { date, at }
    }
    date = addDays(date, 1)
  }
  return undefined
}

/** Whether a routine has stopped by itself: its last date is past, or it has run as often as it may. */
export function endedBy(
  { ends }: Pick<GateRoutine, "ends">,
  now: { date: string; runs: number }
): "date" | "runs" | undefined {
  if (ends?.type === "date" && now.date > ends.date) return "date"
  if (ends?.type === "runs" && now.runs >= ends.runs) return "runs"
  return undefined
}

/** A run named by what started it, as every part of eido writes it down. */
export const routineSlot = {
  mail: (sha256: string): string => `mail:${sha256}`,
  bill: (obligation: number, due: string): string =>
    `bill:${String(obligation)}:${due}`,
} as const

/** What a run is named after. A slot that is a date is a routine with a time. */
export function parseSlot(
  slot: string
):
  | { type: "time"; date: string }
  | { type: "mail"; sha256: string }
  | { type: "bill"; obligation: string; due: string } {
  const [type, first = "", second = ""] = slot.split(":")
  if (type === "mail") return { type, sha256: first }
  if (type === "bill") return { type, obligation: first, due: second }
  return { type: "time", date: slot }
}

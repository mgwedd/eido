"use client"

import * as React from "react"
import Link from "next/link"

import { cn } from "@eido/ui/lib/utils"
import { FoldButton } from "@/components/day-section"
import {
  drawDay,
  type DayBar,
  type DayFold,
  type DayItem,
  type DayMoment,
  type DayRow,
} from "@/lib/day-line"
import { thingHref } from "@/lib/things"
import { bareTime, clockTime, eventTimes, eventTitle } from "@/lib/today-events"

const BAR: Readonly<Record<DayBar["look"], string>> = {
  so: "fill-flow",
  waits: "fill-card stroke-wait",
  past: "fill-muted-foreground",
}

type Clock = { timeZone: string; date: string }

function EventRow({
  event,
  clock,
  range,
}: {
  event: DayMoment
  clock: Clock
  range: boolean
}) {
  const times = eventTimes(event, clock)
  const waits = event.intentId !== null
  const row = (
    <>
      <span
        className={cn(
          "line-clamp-2 min-w-0 flex-1 leading-5 font-medium break-words",
          waits
            ? "text-wait"
            : event.past && "font-normal text-muted-foreground"
        )}
        title={eventTitle(event.title)}
      >
        {eventTitle(event.title)}
      </span>
      <span
        aria-hidden
        className={cn(
          "shrink-0 text-sm whitespace-nowrap tabular-nums",
          waits ? "text-wait" : "text-muted-foreground"
        )}
      >
        {range ? times.range : times.short}
      </span>
      <span className="sr-only">
        , {times.spoken}
        {waits ? ", waits for you" : event.past ? ", over" : ""}
      </span>
    </>
  )
  return event.intentId === null ? (
    row
  ) : (
    <Link
      href={thingHref("waiting", { intent: event.intentId })}
      className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-md underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {row}
    </Link>
  )
}

function FoldRow({
  fold,
  open,
  clock,
  onToggle,
}: {
  fold: DayFold
  open: boolean
  clock: Clock
  onToggle: () => void
}) {
  const first = fold.events[0]
  const last = fold.events.at(-1)
  return (
    <FoldButton
      open={open}
      onToggle={onToggle}
      quiet={fold.earlier}
      title={`${String(fold.events.length)} ${fold.earlier ? "earlier" : "back to back"}`}
      detail={fold.events.map(({ title }) => eventTitle(title)).join(", ")}
      aside={
        fold.earlier || first === undefined || last === undefined ? null : (
          <span className="shrink-0 text-sm whitespace-nowrap text-muted-foreground tabular-nums">
            {bareTime(first.start, clock.timeZone)} to{" "}
            {bareTime(last.end, clock.timeZone)}
          </span>
        )
      }
    />
  )
}

const keyOf = (row: DayRow): string =>
  row.kind === "now"
    ? "now"
    : row.kind === "fold"
      ? row.fold.id
      : `${row.event.id} ${String(row.event.start)}`

/**
 * The day on one line, from the top down: a bar for each event, side by side where they overlap,
 * and now marked. The picture is decoration: each row says its event and its time in words.
 */
export function DayLine({
  items,
  now,
  clock,
  range = false,
}: {
  items: readonly DayItem[]
  /** Null when it is not this day. */
  now: number | null
  clock: Clock
  /** Shows when each event ends too. */
  range?: boolean
}) {
  const [open, setOpen] = React.useState<ReadonlySet<string>>(new Set())
  const toggle = (id: string) =>
    setOpen((current) => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  const drawing = drawDay(items, now, open)
  return (
    <div className="relative" style={{ height: drawing.height }}>
      <svg
        aria-hidden
        className="absolute inset-y-0 left-0 h-full"
        style={{ width: drawing.left }}
      >
        <path
          d={`M10 ${String(drawing.now !== null && drawing.rows[0]?.kind === "now" ? drawing.now.y : 0)}V${String(drawing.height)}`}
          className="fill-none stroke-muted-foreground/60"
          strokeWidth={2}
        />
        {drawing.tracks.map(({ path, waits }) => (
          <path
            key={path}
            d={path}
            className={cn(
              "fill-none",
              waits ? "stroke-wait" : "stroke-muted-foreground/60"
            )}
            strokeWidth={2}
            strokeDasharray={waits ? "3 5" : undefined}
          />
        ))}
        {drawing.brackets.map((path) => (
          <path
            key={path}
            d={path}
            className="fill-none stroke-muted-foreground"
            strokeWidth={1.5}
          />
        ))}
        {drawing.bars.map(({ key, look, ...bar }) => (
          <rect
            key={key}
            {...bar}
            rx={bar.width / 2}
            data-mark={look}
            className={BAR[look]}
            strokeWidth={look === "waits" ? 2 : undefined}
            strokeDasharray={look === "waits" ? "3 4" : undefined}
          />
        ))}
        {drawing.now === null ? null : (
          <circle
            cx={drawing.now.x}
            cy={drawing.now.y}
            r={6}
            strokeWidth={4}
            className="fill-foreground stroke-card"
          />
        )}
      </svg>
      <ol>
        {drawing.rows.map((row) => (
          <li
            key={keyOf(row)}
            aria-current={row.kind === "now" ? "time" : undefined}
            className="absolute right-0 flex items-center gap-3"
            style={{ left: drawing.left, top: row.y, height: row.height }}
          >
            {row.kind === "now" && now !== null ? (
              <span className="text-sm font-semibold tabular-nums">
                <span className="sr-only">Now, </span>
                {clockTime(now, clock.timeZone)}
              </span>
            ) : row.kind === "event" ? (
              <EventRow event={row.event} clock={clock} range={range} />
            ) : row.kind === "fold" ? (
              <FoldRow
                fold={row.fold}
                open={row.open}
                clock={clock}
                onToggle={() => toggle(row.fold.id)}
              />
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  )
}

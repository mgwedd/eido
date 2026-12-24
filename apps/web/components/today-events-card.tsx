"use client"

import * as React from "react"
import Link from "next/link"

import type { CoreApiTodayEvents } from "@eido/schemas"
import { DayLine } from "@/components/day-line"
import { DaySkeleton, FoldButton, ReadProblem } from "@/components/day-section"
import type { ThingSize } from "@/components/things/context"
import { Dot, ThingRow } from "@/components/things/marks"
import { cardDay, foldRuns, orderDay } from "@/lib/day-line"
import { thingHref } from "@/lib/things"
import type { PendingIntent } from "@/lib/today"
import {
  dayIn,
  eventTitle,
  eventsSummary,
  ownerClock,
  proposedOn,
  splitEvents,
  unavailableMessage,
  type DayEvent,
} from "@/lib/today-events"

export type TodayEventsState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; data: CoreApiTodayEvents }

/** Lines of the day a card shows from now on, before "more". */
const CARD_LINES = 6
/** More all-day events than this fold into one line. */
const ALL_DAY_ROWS = 2

function AllDay({ events }: { events: readonly DayEvent[] }) {
  const [open, setOpen] = React.useState(false)
  if (events.length === 0) return null
  const folds = events.length > ALL_DAY_ROWS
  return (
    <div className="flex flex-col pl-8.5">
      {folds ? (
        <FoldButton
          open={open}
          onToggle={() => setOpen(!open)}
          title={`${String(events.length)} all day`}
          detail={events.map(({ title }) => eventTitle(title)).join(", ")}
        />
      ) : null}
      {!folds || open ? (
        <ul aria-label="All day" className="flex flex-col">
          {events.map((event) => (
            <li
              key={`${event.id} ${event.start}`}
              className="flex min-h-9 items-center gap-3"
            >
              {event.intentId === undefined ? (
                <span className="min-w-0 flex-1 font-medium break-words">
                  {eventTitle(event.title)}
                </span>
              ) : (
                <Link
                  href={thingHref("waiting", { intent: event.intentId })}
                  className="flex min-h-11 min-w-0 flex-1 items-center font-medium break-words text-wait underline-offset-4 hover:underline"
                >
                  {eventTitle(event.title)}
                  <span className="sr-only">, waits for you</span>
                </Link>
              )}
              <span className="shrink-0 text-sm text-muted-foreground">
                All day
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * The day's Apple Calendar events on one line, read-only. A card starts at now and stays short; at
 * full size the line holds the whole day, with when each event ends.
 */
export function TodayEvents({
  state,
  intents = [],
  now,
  size,
  onRetry,
}: {
  state: TodayEventsState
  /** What waits for approval: a new event among it shows on its day as proposed. */
  intents?: readonly PendingIntent[]
  now: Date
  size: ThingSize
  onRetry: () => void
}) {
  if (state.status === "loading")
    return (
      <>
        <p role="status" className="sr-only">
          Loading today&apos;s events…
        </p>
        <DaySkeleton rows={3} />
      </>
    )
  if (state.status === "error")
    return (
      <ReadProblem text="Couldn't load today's events." onRetry={onRetry} />
    )
  const { data } = state
  if (!data.appleCalendarAvailable)
    return (
      <ThingRow
        mark={<Dot mark="stopped" />}
        title={
          <p role="status" className="text-sm font-normal">
            {unavailableMessage(data.unavailableCause)}
          </p>
        }
      >
        <Link
          href={thingHref("connections", { connector: "apple-eventkit" })}
          className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
        >
          Open
        </Link>
      </ThingRow>
    )
  const clock = ownerClock(data, now)
  const dayEvents = [...data.events, ...proposedOn(intents, clock)]
  if (dayEvents.length === 0)
    return (
      <p role="status" className="text-muted-foreground">
        Nothing on your calendar today.
      </p>
    )

  const { allDay, timed } = splitEvents(dayEvents, clock)
  const at = now.getTime()
  const events = orderDay(timed, at)
  const { items, more } =
    size === "card"
      ? cardDay(events, at, CARD_LINES)
      : { items: foldRuns(events, at), more: 0 }
  return (
    <div className="flex flex-col gap-2">
      <p role="status" className="sr-only">
        {eventsSummary(dayEvents.length)}
      </p>
      <AllDay events={allDay} />
      {items.length === 0 ? null : (
        <DayLine
          items={items}
          now={dayIn(at, clock.timeZone) === clock.date ? at : null}
          clock={clock}
          range={size === "full"}
        />
      )}
      {more > 0 ? (
        <Link
          href={thingHref("day", {}, { full: true })}
          className="inline-flex min-h-11 items-center self-start pl-8.5 text-sm underline underline-offset-4"
        >
          {`${String(more)} more today`}
        </Link>
      ) : null}
    </div>
  )
}

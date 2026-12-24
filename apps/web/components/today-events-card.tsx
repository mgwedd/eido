"use client"

import * as React from "react"
import { TriangleAlert } from "lucide-react"

import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import { TodayEventsSkeleton } from "@/components/skeletons"
import { cn } from "@eido/ui/lib/utils"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  eventsSummary,
  formatEventTime,
  hasEnded,
  loadTodayEvents,
  orderEvents,
  unavailableMessage,
} from "@/lib/today-events"
import type { CoreApiTodayEvents } from "@eido/schemas"

export type TodayEventsState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; data: CoreApiTodayEvents }

/** Loads the day's events; a signed-out reply sends the browser to unlock. */
export function useTodayEvents(): {
  state: TodayEventsState
  retry: () => void
} {
  const [state, setState] = React.useState<TodayEventsState>({
    status: "loading",
  })
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    const controller = new AbortController()
    void loadTodayEvents(controller.signal).then((result) => {
      if (controller.signal.aborted) return
      if (result.status === "unauthenticated") {
        window.location.replace(
          expiredUnlockUrl(window.location.pathname + window.location.search)
        )
        return
      }
      setState(
        keepShown<TodayEventsState>(
          result.status === "ok"
            ? { status: "ready", data: result.data }
            : { status: "error" }
        )
      )
    })
    return () => controller.abort()
  }, [attempt])
  useRefreshOnReturn(() => setAttempt((n) => n + 1))

  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    setAttempt((n) => n + 1)
  }, [])
  return { state, retry }
}

/** The Today's events card: the current day's Apple Calendar events, read-only. */
export function TodayEventsCard({
  state,
  now,
  onRetry,
}: {
  state: TodayEventsState
  now: Date
  onRetry: () => void
}) {
  const events = state.status === "ready" ? orderEvents(state.data.events) : []
  const unavailable =
    state.status === "ready" && !state.data.appleCalendarAvailable
      ? state.data.unavailableCause
      : null
  const available = unavailable === null
  return (
    <Card role="region" aria-labelledby="today-events-heading">
      <CardHeader>
        <h2
          id="today-events-heading"
          className="text-xs font-semibold tracking-wider text-muted-foreground uppercase"
        >
          Today&apos;s events
        </h2>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {state.status === "loading" ? (
          <>
            <p role="status" className="sr-only">
              Loading today&apos;s events…
            </p>
            <TodayEventsSkeleton />
          </>
        ) : null}
        {state.status === "error" ? (
          <>
            <p role="alert" className="text-sm">
              Couldn&apos;t load today&apos;s events.
            </p>
            <Button variant="outline" onClick={onRetry} className="self-start">
              Retry
            </Button>
          </>
        ) : null}
        {unavailable !== null ? (
          <Alert
            role="status"
            className="border-status-warn/40 text-status-warn"
          >
            <TriangleAlert aria-hidden />
            <AlertDescription className="text-current/90">
              {unavailableMessage(unavailable)}
            </AlertDescription>
          </Alert>
        ) : null}
        {available && state.status === "ready" && events.length === 0 ? (
          <p role="status" className="text-sm text-muted-foreground">
            No events today.
          </p>
        ) : null}
        {available && state.status === "ready" && events.length > 0 ? (
          <>
            <p role="status" className="sr-only">
              {eventsSummary(events.length)}
            </p>
            <ul className="flex flex-col divide-y divide-border">
              {events.map((event) => (
                <li
                  key={event.id}
                  className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0"
                >
                  <span className="w-24 flex-none font-mono text-xs text-muted-foreground tabular-nums">
                    {formatEventTime(event, state.data.timezone)}
                  </span>
                  <span
                    className={cn(
                      "min-w-0 flex-1 text-sm break-words",
                      hasEnded(event, now) && "text-muted-foreground"
                    )}
                  >
                    {event.title === "" ? "Untitled event" : event.title}
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </CardContent>
    </Card>
  )
}

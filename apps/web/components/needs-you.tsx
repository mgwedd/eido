"use client"

import * as React from "react"
import Link from "next/link"
import { Inbox, Newspaper, Receipt } from "lucide-react"

import { buttonVariants } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { cn } from "@eido/ui/lib/utils"
import { AccessReviewLine } from "@/components/access-review-line"
import { AlertsStoppedLine } from "@/components/alerts-stopped-line"
import {
  ConnectorsSection,
  type ConnectorsState,
} from "@/components/connectors-card"
import {
  DaySection,
  DaySkeleton,
  OpenRow,
  ReadProblem,
} from "@/components/day-section"
import { DoneAutomatically } from "@/components/done-automatically-card"
import { DueSoonSection } from "@/components/due-soon-card"
import {
  MorningBriefSection,
  MorningBriefWarnings,
} from "@/components/morning-brief-card"
import { PasswordNoticeOnDay } from "@/components/password-notice"
import { useThingTitle, type ThingSize } from "@/components/things/context"
import { Dot, Rest, ThingRows } from "@/components/things/marks"
import { TodayEvents } from "@/components/today-events-card"
import { useNotPaid } from "@/hooks/use-looks-paid"
import { useNow } from "@/hooks/use-now"
import { useRead } from "@/hooks/use-read"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { useThingsTodos } from "@/hooks/use-things-todos"
import { useWorkChanged } from "@/hooks/use-work-changed"
import { loadConnectors } from "@/lib/connectors"
import { notRunSummary } from "@/lib/exec-outcome"
import { NO_TODOS, type ThingsTodos } from "@/lib/queue/todos"
import { thingHref } from "@/lib/things"
import {
  pendingLabel,
  needsYouSummary,
  selectNeedsYou,
  type PendingIntent,
} from "@/lib/today"
import { briefCount, loadLatestBrief, type BriefState } from "@/lib/today-brief"
import { stoppedConnections } from "@/lib/today-connectors"
import {
  formatDueText,
  loadDuePage,
  LOCAL_STORAGE_ENTITY_KEY,
  nextBill,
} from "@/lib/today-due-soon"
import {
  dayIn,
  loadTodayEvents,
  longDateOf,
  ownerClock,
  weekdayOf,
} from "@/lib/today-events"
import { loadNeedsYou, type NeedsYou } from "@/lib/today-needs"
import {
  loadRoutineNeeds,
  stoppedChip,
  suggestedChip,
  type RoutineNeeds,
} from "@/lib/today-routines"

export type NeedsYouState = { status: "loading" } | NeedsYou
export type RoutineNeedsState =
  { status: "loading" | "error" } | ({ status: "ready" } & RoutineNeeds)

/** Nobody said whether the routines ran, though the gate may have said which are suggested. */
const routinesUnchecked = (state: RoutineNeedsState): boolean =>
  state.status === "error" ||
  (state.status === "ready" && state.stopped === null)

/** The business the owner picked last, kept on this device. */
function useEntityFilter(asked: string | undefined) {
  const [active, setActive] = React.useState<string>(() => {
    if (asked !== undefined && asked !== "") return asked
    try {
      return localStorage.getItem(LOCAL_STORAGE_ENTITY_KEY) || "all"
    } catch {
      return "all"
    }
  })
  const select = React.useCallback((id: string) => {
    setActive(id)
    try {
      localStorage.setItem(LOCAL_STORAGE_ENTITY_KEY, id)
    } catch {
      // Without storage the choice lasts as long as the card.
    }
  }, [])
  return { active, select }
}

function Chip({
  href,
  icon,
  children,
}: {
  href: string
  icon: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <Link
      href={href}
      className={cn(
        buttonVariants({ variant: "outline" }),
        "h-auto min-h-11 max-w-full shrink rounded-3xl px-3.5 py-1.5 text-left whitespace-normal [&_svg]:text-muted-foreground"
      )}
    >
      {icon}
      <span className="line-clamp-2 min-w-0 break-words">{children}</span>
    </Link>
  )
}

/**
 * What the day asks of the owner, each opening where it is settled. Nothing when it asks nothing.
 * The first time they come together: one that came late would push the others from under a finger.
 */
export function DayChips({
  needs,
  routines,
  bill,
  connectors,
  brief,
  loading,
  now,
  day,
}: {
  needs: NeedsYouState
  routines: RoutineNeedsState
  bill: ReturnType<typeof nextBill>
  connectors: ConnectorsState
  brief: BriefState
  /** Whether any of these is still being read. */
  loading: boolean
  now: Date
  /** Any moment of the owner's day, which bills are counted from. */
  day: Date
}) {
  const [read, setRead] = React.useState(false)
  if (!read) {
    if (loading)
      return (
        <div aria-hidden className="flex gap-2">
          <Skeleton className="h-11 w-40 rounded-full" />
        </div>
      )
    setRead(true)
  }
  const waiting = needs.status === "ready" ? needs.waiting : 0
  const notRun = needs.status === "ready" ? (needs.notRun ?? []) : []
  const inBrief = brief.status === "ready" ? briefCount(brief.brief) : 0
  const stopped =
    connectors.status === "ready"
      ? stoppedConnections(connectors.connectors, now)
      : []
  const [first] = stopped
  const [routineStopped, suggested] =
    routines.status === "ready"
      ? [stoppedChip(routines.stopped ?? []), suggestedChip(routines.suggested)]
      : []
  if (
    waiting + notRun.length + inBrief === 0 &&
    routineStopped === undefined &&
    suggested === undefined &&
    bill === undefined &&
    first === undefined
  )
    return null
  return (
    <div className="flex flex-wrap gap-2">
      {notRun.length > 0 ? (
        <Chip href={thingHref("done")} icon={<Dot mark="stopped" />}>
          {notRunSummary(notRun).title}
        </Chip>
      ) : null}
      {routineStopped === undefined ? null : (
        <Chip href={routineStopped.href} icon={<Dot mark="stopped" />}>
          {routineStopped.text}
        </Chip>
      )}
      {first === undefined ? null : (
        <Chip
          href={stopped.length === 1 ? first.href : thingHref("connections")}
          icon={<Dot mark="stopped" />}
        >
          {stopped.length === 1
            ? `${first.names} stopped`
            : "Several connections stopped"}
        </Chip>
      )}
      {waiting > 0 ? (
        <Chip href={thingHref("waiting")} icon={<Inbox aria-hidden />}>
          <span className="font-semibold text-wait">{waiting}</span> waiting for
          you
        </Chip>
      ) : null}
      {suggested === undefined ? null : (
        <Chip href={suggested.href} icon={<Dot mark="waits" />}>
          {suggested.text}
        </Chip>
      )}
      {bill === undefined ? null : (
        <Chip
          href={thingHref("bills", { obligation: String(bill.id) })}
          icon={<Receipt aria-hidden />}
        >
          {`${bill.action}, ${formatDueText(bill.dueAt, day, "short").text}`}
        </Chip>
      )}
      {inBrief > 0 ? (
        <Chip
          href={thingHref("day", {}, { full: true })}
          icon={<Newspaper aria-hidden />}
        >
          {`Morning brief, ${String(inBrief)}`}
        </Chip>
      ) : null}
    </div>
  )
}

/**
 * What waits for approval, oldest first, after the changes and the routines that did not go through,
 * then the routines an assistant suggested.
 */
export function NeedsYouSection({
  state,
  routines,
  now,
  onRetry,
  onRetryRoutines,
  todos = NO_TODOS,
}: {
  state: NeedsYouState
  /** Read apart, so that what waits for approval never waits for it. */
  routines: RoutineNeedsState
  now: Date
  onRetry: () => void
  onRetryRoutines: () => void
  /** What Things calls the to-dos proposals name by id. */
  todos?: ThingsTodos
}) {
  const intents = state.status === "ready" ? state.intents : []
  const shown = selectNeedsYou(intents)
  const waiting = state.status === "ready" ? state.waiting : 0
  const hidden = waiting - shown.length
  const notRun = state.status === "ready" ? state.notRun : []
  const suggested = routines.status === "ready" ? routines.suggested : []
  const stopped = (routines.status === "ready" && routines.stopped) || []
  const unchecked = routinesUnchecked(routines)
  // All the changes that did not go through are one stop, so they count once.
  const total =
    waiting +
    (notRun !== null && notRun.length > 0 ? 1 : 0) +
    stopped.length +
    suggested.length
  const loading =
    state.status === "loading" || (total === 0 && routines.status === "loading")
  return (
    <DaySection title="Needs you">
      {loading ? (
        <>
          <p role="status" className="sr-only">
            Loading what needs you…
          </p>
          <DaySkeleton rows={2} />
        </>
      ) : null}
      {state.status === "error" ? (
        <ReadProblem text="Couldn't load what needs you." onRetry={onRetry} />
      ) : null}
      {state.status === "ready" &&
      routines.status === "ready" &&
      !unchecked &&
      total === 0 &&
      notRun !== null ? (
        <Rest>Nothing waiting for you.</Rest>
      ) : null}
      {!loading && total > 0 ? (
        <>
          <p role="status" className="sr-only">
            {needsYouSummary(total)}
          </p>
          <ThingRows>
            {notRun !== null && notRun.length > 0 ? (
              <li>
                <OpenRow
                  href={thingHref("done")}
                  mark="stopped"
                  {...notRunSummary(notRun)}
                />
              </li>
            ) : null}
            {stopped.map(({ name, detail, href }) => (
              <li key={href}>
                <OpenRow
                  href={href}
                  mark="stopped"
                  title={name}
                  detail={detail}
                />
              </li>
            ))}
            {shown.map((intent) => (
              <li key={intent.id}>
                <OpenRow
                  href={thingHref("waiting", { intent: intent.id })}
                  mark="waits"
                  {...pendingLabel(intent, now, todos)}
                />
              </li>
            ))}
            {suggested.map(({ name, detail, href }) => (
              <li key={href}>
                <OpenRow
                  href={href}
                  mark="waits"
                  title={name}
                  detail={detail}
                />
              </li>
            ))}
          </ThingRows>
          {hidden > 0 ? (
            <Link
              href={thingHref("waiting")}
              className="inline-flex min-h-11 items-center self-start text-sm underline underline-offset-4"
            >
              {`${String(hidden)} more`}
            </Link>
          ) : null}
        </>
      ) : null}
      {notRun === null ? (
        <ReadProblem
          text="Couldn't check whether your changes went through."
          onRetry={onRetry}
        />
      ) : null}
      {unchecked ? (
        <ReadProblem
          text="Couldn't check your routines."
          onRetry={onRetryRoutines}
        />
      ) : null}
    </DaySection>
  )
}

const listed = new Intl.ListFormat("en-US", { type: "conjunction" })
const NONE: readonly PendingIntent[] = []

/**
 * The owner's day. A card is the day on a line, what asks for the owner and what the brief says is
 * overdue; full size adds the rest of the brief, what is due, what eido did and the connections.
 */
export function TodayView({
  size = "full",
  entity,
}: {
  size?: ThingSize
  /** The business to start the bills with. */
  entity?: string | undefined
}) {
  const now = useNow()
  const needs = useRead(loadNeedsYou)
  const routines = useRead(loadRoutineNeeds)
  const events = useRead(loadTodayEvents)
  const brief = useRead(loadLatestBrief)
  const due = useRead(loadDuePage)
  const connectors = useRead(loadConnectors)
  const filter = useEntityFilter(entity)
  const notPaid = useNotPaid()
  const intents = needs.state.status === "ready" ? needs.state.intents : NONE
  const todos = useThingsTodos(size === "full" ? intents : NONE)
  useSettingsChanged(routines.refresh)
  // What was approved can be an event, and what was paid is in the brief's count.
  const changed = useWorkChanged(() => {
    for (const read of [needs, events, due, brief]) read.refresh()
  })

  // The day is the owner's, by their profile: abroad, this device can be a day ahead of it.
  const ownersDay = due.state.status === "ready" ? due.state.today : undefined
  const day = ownersDay?.date ?? now
  const date =
    events.state.status === "ready"
      ? ownerClock(events.state.data, now).date
      : dayIn(day, new Intl.DateTimeFormat().resolvedOptions().timeZone)
  useThingTitle(size === "card" ? weekdayOf(date) : longDateOf(date))

  if (size === "card") {
    const parts = [
      { read: events, name: "your events" },
      { read: needs, name: "what waits for you" },
      { read: routines, name: "your routines" },
      { read: brief, name: "the morning brief" },
      { read: due, name: "what is due" },
      { read: connectors, name: "your connections" },
    ]
    const failed = parts.filter(
      ({ read }) =>
        read.state.status === "error" ||
        read.state.status === "offline" ||
        (read === routines && routinesUnchecked(routines.state))
    )
    const bill =
      due.state.status === "ready"
        ? nextBill(due.state.entries, notPaid)
        : undefined
    const unchecked =
      needs.state.status === "ready" && needs.state.notRun === null
    return (
      <div className="@container flex flex-col gap-4">
        <AlertsStoppedLine />
        <AccessReviewLine />
        <PasswordNoticeOnDay />
        {events.state.status === "error" ? null : (
          <TodayEvents
            state={events.state}
            intents={intents}
            now={now}
            size="card"
            onRetry={events.retry}
          />
        )}
        <DayChips
          needs={needs.state}
          routines={routines.state}
          bill={bill}
          connectors={connectors.state}
          brief={brief.state}
          loading={[needs, due, connectors, brief].some(
            ({ state }) => state.status === "loading"
          )}
          now={now}
          day={day}
        />
        <MorningBriefWarnings state={brief.state} now={day} bill={bill?.id} />
        {failed.length > 0 ? (
          <ReadProblem
            text={
              failed.length === parts.length
                ? "Couldn't load your day."
                : `Couldn't load ${listed.format(failed.map(({ name }) => name))}.`
            }
            onRetry={() => failed.forEach(({ read }) => read.retry())}
          />
        ) : null}
        {unchecked ? (
          <ReadProblem
            text="Couldn't check whether your changes went through."
            onRetry={needs.retry}
          />
        ) : null}
      </div>
    )
  }

  return (
    <div className="@container flex flex-col gap-6">
      <AlertsStoppedLine />
      <AccessReviewLine />
      <PasswordNoticeOnDay />
      <div className="grid grid-cols-1 items-start gap-8 @3xl:grid-cols-2 @3xl:gap-12">
        <div className="flex min-w-0 flex-col gap-8">
          <TodayEvents
            state={events.state}
            intents={intents}
            now={now}
            size="full"
            onRetry={events.retry}
          />
          <NeedsYouSection
            state={needs.state}
            routines={routines.state}
            now={now}
            onRetry={needs.retry}
            onRetryRoutines={routines.retry}
            todos={todos}
          />
          <MorningBriefSection
            state={brief.state}
            now={day}
            timeZone={ownersDay?.timeZone}
            onRetry={brief.retry}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-8">
          <DueSoonSection
            state={due.state}
            now={day}
            activeEntity={filter.active}
            onSelectEntity={filter.select}
            onRetry={due.retry}
            onChanged={() => {
              brief.refresh()
              changed()
            }}
          />
          <DoneAutomatically />
          <ConnectorsSection
            state={connectors.state}
            now={now}
            onRetry={connectors.retry}
          />
        </div>
      </div>
    </div>
  )
}

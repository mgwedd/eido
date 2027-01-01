"use client"

import * as React from "react"
import { ChevronRight } from "lucide-react"

import { Button } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { useAdmin } from "@/components/admin-step-up"
import { useOpenThing } from "@/components/things/context"
import { ProblemLine } from "@/components/trace-lines"
import { remaining } from "@/lib/admin/elevation"
import type { ThingKind } from "@/lib/things"

// What the settings cards share: how a part loads, fails, groups its rows and opens full size.

export const UNREACHABLE =
  "No answer from your Mac. Check that Tailscale is connected."

/** What an action came to, said where it was started. */
export type Notice = { role: "status" | "alert"; text: string }

export function NoticeLine({ notice }: { notice: Notice | null }) {
  if (notice === null) return null
  if (notice.role === "alert") return <ProblemLine>{notice.text}</ProblemLine>
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {notice.text}
    </p>
  )
}

/** The gate answers but the part on the Mac that starts and stops the others does not. */
export function SupervisorDown() {
  return (
    <ProblemLine>
      eido cannot start, stop or change its parts right now. On the Mac, run{" "}
      <code className="font-mono">pnpm stack:status</code>.
    </ProblemLine>
  )
}

/** Rows that are still being read. */
export function LoadingRows({
  label,
  count,
}: {
  label: string
  count: number
}) {
  return (
    <>
      <p role="status" className="sr-only">
        {label}
      </p>
      <div aria-hidden className="flex flex-col gap-2">
        {Array.from({ length: count }, (_, i) => (
          <Skeleton key={i} className="h-11 w-full" />
        ))}
      </div>
    </>
  )
}

/** One part of a full-size thing, under its own small heading. */
export function Group({
  title,
  action,
  children,
}: {
  title: string
  /** What stands on the right of the heading. */
  action?: React.ReactNode
  children: React.ReactNode
}) {
  const id = React.useId()
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2">
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-3">
        <h3 id={id} className="text-sm font-medium text-muted-foreground">
          {title}
        </h3>
        {action}
      </div>
      {children}
    </section>
  )
}

/** The last line of a card: opens the same thing full size. */
export function OpenFull({
  kind,
  children,
}: {
  kind: ThingKind
  children: React.ReactNode
}) {
  const open = useOpenThing()
  return (
    <Button
      variant="ghost"
      onClick={() => open(kind, {}, { full: true })}
      className="h-auto min-h-11 max-w-full shrink self-start px-0 py-2 text-left whitespace-normal text-muted-foreground hover:bg-transparent dark:hover:bg-transparent"
    >
      {children}
      <ChevronRight aria-hidden />
    </Button>
  )
}

/** While changes that need a passkey first are unlocked: how long that still lasts. */
export function UnlockedFor() {
  const { elevatedUntil } = useAdmin()
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (elevatedUntil === null) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [elevatedUntil])
  if (elevatedUntil === null) return null
  return (
    <p className="text-sm text-muted-foreground tabular-nums">
      Unlocked with your passkey, {remaining(elevatedUntil, now)} left
    </p>
  )
}

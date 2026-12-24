import * as React from "react"
import { CircleAlert, LoaderCircle } from "lucide-react"
import { TraceIcon, TraceLine, TraceTitle } from "@eido/ui/components/trace"
import { cn } from "@eido/ui/lib/utils"

/** A step still running: the line shimmers until its outcome replaces it. */
export function RunningLine({ label }: { label: string }) {
  return (
    <TraceLine status="running" role="status">
      <TraceIcon>
        <LoaderCircle className="motion-safe:animate-spin" />
      </TraceIcon>
      <TraceTitle>{label}</TraceTitle>
    </TraceLine>
  )
}

/** What went wrong, to read in ink: only the mark is red. */
export function ProblemLine({
  className,
  children,
}: {
  className?: string
  children: React.ReactNode
}) {
  return (
    <TraceLine
      role="alert"
      className={cn("items-start text-foreground", className)}
    >
      <TraceIcon className="mt-0.5 text-destructive">
        <CircleAlert />
      </TraceIcon>
      <TraceTitle className="whitespace-normal">{children}</TraceTitle>
    </TraceLine>
  )
}

/** What a step ended in. It wraps, and a failure is announced as an alert. */
export function OutcomeLine({
  role,
  icon = <CircleAlert />,
  children,
}: {
  role: "status" | "alert"
  icon?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <TraceLine
      role={role}
      status={role === "alert" ? "error" : undefined}
      className="items-start"
    >
      <TraceIcon className="mt-0.5">{icon}</TraceIcon>
      <TraceTitle className="whitespace-normal">{children}</TraceTitle>
    </TraceLine>
  )
}

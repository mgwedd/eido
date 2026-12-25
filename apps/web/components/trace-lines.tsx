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

/**
 * What went wrong, to read in ink: only the mark is red. The one way to say a problem. A warning
 * that guards a signature is louder and has its own box.
 */
export function ProblemLine({
  className,
  children,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <TraceLine
      role="alert"
      className={cn("items-start text-foreground", className)}
      {...props}
    >
      <TraceIcon className="mt-0.5 text-destructive">
        <CircleAlert />
      </TraceIcon>
      <TraceTitle className="wrap-anywhere whitespace-normal">
        {children}
      </TraceTitle>
    </TraceLine>
  )
}

/** What a step ended in, when it did not fail. It wraps. */
export function OutcomeLine({
  icon = <CircleAlert />,
  children,
}: {
  icon?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <TraceLine role="status" className="items-start">
      <TraceIcon className="mt-0.5">{icon}</TraceIcon>
      <TraceTitle className="whitespace-normal">{children}</TraceTitle>
    </TraceLine>
  )
}

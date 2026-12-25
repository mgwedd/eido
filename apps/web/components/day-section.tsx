"use client"

import * as React from "react"
import Link from "next/link"
import { ChevronDown, ChevronRight } from "lucide-react"

import { Button } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { cn } from "@eido/ui/lib/utils"
import { MarkColumn, ThingRow } from "@/components/things/marks"
import { ProblemLine } from "@/components/trace-lines"

/** One part of a thing at full size, under a quiet heading. */
export function DaySection({
  title,
  aside,
  children,
}: {
  title: string
  /** Beside the heading: when it was made, a filter. */
  aside?: React.ReactNode
  children: React.ReactNode
}) {
  const id = React.useId()
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h3 id={id} className="text-sm font-medium text-muted-foreground">
          {title}
        </h3>
        {aside}
      </div>
      {children}
    </section>
  )
}

/**
 * What could not be loaded or done, in every card, and Retry. The alert is the message alone, so Retry is
 * not read as part of it.
 */
export function ReadProblem({
  text,
  onRetry,
  disabled = false,
}: {
  text: string
  onRetry: () => void
  disabled?: boolean
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <ProblemLine>{text}</ProblemLine>
      <Button
        variant="outline"
        disabled={disabled}
        onClick={onRetry}
        className="min-h-11"
      >
        Retry
      </Button>
    </div>
  )
}

/** Rows that stand in while a part is read. */
export function DaySkeleton({ rows }: { rows: number }) {
  return (
    <div aria-hidden className="flex flex-col gap-3 py-1.5">
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} className="h-8 w-full" />
      ))}
    </div>
  )
}

/** One line that stands for several, and opens to them. What it opens is drawn by the caller. */
export function FoldButton({
  open,
  onToggle,
  mark,
  title,
  detail,
  aside,
  quiet = false,
}: {
  open: boolean
  onToggle: () => void
  mark?: React.ReactNode
  title: string
  /** What is inside, while it is closed. */
  detail?: string
  aside?: React.ReactNode
  /** For what is over. */
  quiet?: boolean
}) {
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="group flex min-h-12 w-full items-center gap-3 rounded-md text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {mark}
      <span className="flex min-w-0 flex-1 flex-col">
        <span
          className={cn(
            "underline-offset-4 group-hover:underline",
            quiet ? "text-muted-foreground" : "font-medium"
          )}
        >
          {title}
        </span>
        {open || detail === undefined ? null : (
          <span className="truncate text-xs text-muted-foreground">
            {detail}
          </span>
        )}
      </span>
      {aside}
      <Chevron aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </button>
  )
}

/** A row that is a link as a whole. */
export function OpenRow({
  href,
  mark,
  title,
  detail,
}: {
  href: string
  mark: "waits" | "stopped"
  title: string
  detail?: string
}) {
  return (
    <Link
      href={href}
      className="block rounded-md underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <ThingRow mark={<MarkColumn mark={mark} />} title={title} detail={detail}>
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground"
        />
      </ThingRow>
    </Link>
  )
}

import type * as React from "react"
import { ChevronRight } from "lucide-react"

import { Exact } from "@/components/exact"

// The one visual rule: solid is so (and pulses while it is being done), dashed waits for the
// owner, a gap or red is stopped, an empty ring is over or not in use. Dashed in grey is still to
// come.

export type Mark = "so" | "busy" | "waits" | "stopped" | "past" | "next"

const DOT: Readonly<Record<Mark, string>> = {
  so: "size-3 bg-flow",
  busy: "size-3 animate-pulse bg-flow motion-reduce:animate-none",
  waits: "size-3.5 border-2 border-dashed border-wait bg-card",
  stopped: "size-3 border-2 border-destructive bg-card",
  past: "size-3 border-2 border-muted-foreground bg-card",
  next: "size-3.5 border-2 border-dashed border-muted-foreground bg-card",
}

/** Decoration only: the row beside it says the same in words. */
export function Dot({ mark }: { mark: Mark }) {
  return (
    <span
      aria-hidden
      data-mark={mark}
      className={`shrink-0 rounded-full ${DOT[mark]}`}
    />
  )
}

/** A mark in a column of its own, so what stands beside any of them lines up. */
export function MarkColumn({ mark }: { mark: Mark }) {
  return (
    <span className="flex h-6 w-3.5 shrink-0 items-center justify-center">
      <Dot mark={mark} />
    </span>
  )
}

/** A short line that ends: nothing is on its way, and nothing waits. Decoration only. */
export function RestMark() {
  return (
    <span aria-hidden className="flex w-9 shrink-0 items-center">
      <span className="flex-1 border-t-2 border-flow" />
      <Dot mark="so" />
    </span>
  )
}

/** Nothing to do, said so that it looks like rest and not like something missing. */
export function Rest({ children }: { children: string }) {
  return (
    <p
      role="status"
      className="flex min-h-11 items-center gap-3 text-muted-foreground"
    >
      <RestMark />
      <span className="min-w-0">{children}</span>
    </p>
  )
}

/**
 * Where something goes: from, a line, to. Dashed until the owner approves it. Both ends stand whole,
 * however long: an address cut short could be anybody's.
 */
export function FlowLine({
  from,
  to,
  mark,
  waited = false,
}: {
  from: string
  to: string
  mark: Mark
  /** The owner saw it wait just now: when it is so, the dashes fill in from left to right. */
  waited?: boolean
}) {
  const end =
    "rounded-2xl border bg-card px-3.5 py-1.5 [overflow-wrap:anywhere]"
  const line = "min-w-6 flex-1 border-t-2"
  return (
    <div className="flex items-center text-sm font-medium" data-mark={mark}>
      <span className={`${end} max-w-1/2 shrink-0`}>
        <Exact>{from}</Exact>
      </span>
      {mark === "stopped" ? (
        <span aria-hidden className="flex min-w-14 flex-1 gap-3">
          <span className={`${line} border-destructive`} />
          <span className={`${line} border-destructive`} />
        </span>
      ) : mark === "so" && waited ? (
        <span aria-hidden className="relative min-w-6 flex-1">
          <span className="block border-t-2 border-flow motion-safe:animate-line-drawn" />
          <span className="absolute inset-x-0 top-0 hidden border-t-2 border-dashed border-wait motion-safe:block motion-safe:animate-line-gone" />
        </span>
      ) : (
        <span
          aria-hidden
          className={`${line} ${mark === "waits" ? "border-dashed border-wait" : "border-flow"}`}
        />
      )}
      <ChevronRight
        aria-hidden
        className={`-ml-1 size-4 shrink-0 ${mark === "waits" ? "text-wait" : mark === "stopped" ? "text-destructive" : "text-flow"}`}
      />
      <span className={`${end} min-w-0`}>
        <Exact>{to}</Exact>
      </span>
    </div>
  )
}

/** Rows with a hairline between them. */
export function ThingRows(props: React.ComponentProps<"ul">) {
  return <ul {...props} className="flex flex-col divide-y [&>li]:min-w-0" />
}

/**
 * One row: a mark or icon, a title, one line of detail, and what can be done on the right. With large
 * text that goes on a line of its own, so no word of the title is cut in two.
 */
export function ThingRow({
  mark,
  title,
  detail,
  children,
}: {
  mark?: React.ReactNode
  title: React.ReactNode
  detail?: React.ReactNode
  children?: React.ReactNode
}) {
  return (
    <div className="flex min-h-12 flex-wrap items-center justify-end gap-x-3 gap-y-1 py-1.5">
      <div className="flex min-w-0 flex-1 basis-28 items-center gap-3">
        {mark}
        <div className="min-w-0 flex-1">
          <div className="font-medium break-words">{title}</div>
          {detail !== undefined && (
            <div className="text-sm break-words text-muted-foreground">
              {detail}
            </div>
          )}
        </div>
      </div>
      {children}
    </div>
  )
}

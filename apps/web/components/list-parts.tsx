"use client"

import type * as React from "react"
import Link from "next/link"
import { Button } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@eido/ui/components/toggle-group"
import { cn } from "@eido/ui/lib/utils"
import { useOpenThing } from "@/components/things/context"
import type { ThingKind, ThingParams } from "@/lib/things"
import type { FilterEntity } from "@/lib/today-due-soon"

// What the list cards share: bills, replies, money, documents and collections.

/** One choice out of a few, as pills that wrap. */
export function FilterPills({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: string
  options: readonly { value: string; label: string }[]
  onChange: (value: string) => void
}) {
  return (
    <ToggleGroup
      aria-label={label}
      variant="outline"
      spacing={1}
      value={[value]}
      onValueChange={(next) => {
        const [chosen] = next
        if (chosen !== undefined) onChange(chosen)
      }}
      className="max-w-full flex-wrap"
    >
      {options.map((option) => (
        <ToggleGroupItem
          key={option.value}
          value={option.value}
          className="h-auto min-h-11 max-w-full rounded-[1.375rem] px-4 py-1.5 whitespace-normal aria-pressed:bg-foreground aria-pressed:text-background"
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {option.label}
          </span>
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

/** The business filter; nothing while there is only one side to filter by. */
export function BusinessFilter({
  businesses,
  value,
  onChange,
}: {
  businesses: readonly FilterEntity[]
  value: string
  onChange: (value: string) => void
}) {
  if (businesses.length < 2 && value === "all") return null
  return (
    <FilterPills
      label="Business"
      value={value}
      options={[
        { value: "all", label: "All" },
        ...businesses.map(({ id, name }) => ({ value: id, label: name })),
      ]}
      onChange={onChange}
    />
  )
}

/** Rows on their way. */
export function LoadingRows({ label, rows }: { label: string; rows: number }) {
  return (
    <div className="flex flex-col gap-2">
      <p role="status" className="sr-only">
        {label}
      </p>
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} className="h-11 w-full" />
      ))}
    </div>
  )
}

export function LoadFailed({
  message,
  onRetry,
}: {
  message: string
  onRetry: () => void
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p role="alert" className="text-sm text-destructive">
        {message}
      </p>
      <Button variant="outline" className="min-h-11" onClick={onRetry}>
        Retry
      </Button>
    </div>
  )
}

/** A list with nothing in it, or a line about what the list leaves out. */
export function ListNote({ children }: { children: React.ReactNode }) {
  return (
    <p role="status" className="py-2 text-sm text-muted-foreground">
      {children}
    </p>
  )
}

/** A quiet button that opens a thing, full size unless it says otherwise. */
export function OpenButton({
  kind,
  params,
  full = true,
  children,
}: {
  kind: ThingKind
  params?: ThingParams
  full?: boolean
  children: React.ReactNode
}) {
  const open = useOpenThing()
  return (
    <Button
      variant="ghost"
      className="min-h-11 px-3 text-muted-foreground"
      onClick={() => open(kind, params, { full })}
    >
      {children}
    </Button>
  )
}

/** The buttons under a card's rows. */
export function CardFoot({ children }: { children: React.ReactNode }) {
  return <div className="-mx-3 -mb-1 flex flex-wrap">{children}</div>
}

/** The next page of a list, when there is one. */
export function LoadMore({
  more,
  hasNext,
  onLoadMore,
}: {
  more: "idle" | "loading" | "error"
  hasNext: boolean
  onLoadMore: () => void
}) {
  return (
    <>
      {more === "error" ? (
        <p role="alert" className="text-sm text-destructive">
          Could not load more.
        </p>
      ) : null}
      {hasNext ? (
        <Button
          variant="outline"
          className="min-h-11 self-center px-6"
          disabled={more === "loading"}
          onClick={onLoadMore}
        >
          {more === "loading" ? "Loading more…" : "Load more"}
        </Button>
      ) : null}
    </>
  )
}

/** The row's own link, which covers the row. What else can be pressed goes in `RowActions`. */
export function RowLink({
  className,
  ...props
}: React.ComponentProps<typeof Link>) {
  return (
    <Link
      {...props}
      className={cn(
        "underline-offset-4 outline-none after:absolute after:inset-x-0 after:inset-y-0.5 after:rounded-lg hover:underline focus-visible:after:ring-2 focus-visible:after:ring-ring",
        className
      )}
    />
  )
}

/** A row that a `RowLink` covers. */
export function LinkRow(props: React.ComponentProps<"li">) {
  return <li {...props} className={cn("relative", props.className)} />
}

/** What is on the right of a row, above its link. */
export function RowActions({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative z-1 flex shrink-0 flex-col items-end gap-x-3 @xs:flex-row @xs:items-center">
      {children}
    </div>
  )
}

/** Each fact as a term and what it is. */
export function Facts({ children }: { children: React.ReactNode }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm [&>dd]:break-words [&>dt]:text-muted-foreground">
      {children}
    </dl>
  )
}

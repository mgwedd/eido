"use client"

import * as React from "react"
import Link from "next/link"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent, CardHeader } from "@eido/ui/components/card"
import { LooksPaid } from "@/components/looks-paid"
import { DueSoonSkeleton } from "@/components/skeletons"
import { cn } from "@eido/ui/lib/utils"
import { useLooksPaid } from "@/hooks/use-looks-paid"
import { ledgerObligationUrl } from "@/lib/today-brief"
import {
  documentSpanUrl,
  DUE_SOON_DESKTOP_LIMIT,
  DUE_SOON_PHONE_LIMIT,
  filterDueSoon,
  formatDueText,
  limitDueSoon,
  moreDueText,
  obligationStatusChip,
  openLedgerUrl,
  sortDueSoon,
  type DueSoonEntry,
  type DueSoonState,
  type FilterEntity,
  type StatusChipVariant,
} from "@/lib/today-due-soon"

interface DueSoonCardProps {
  state: DueSoonState
  /** Any moment of the day the rows are counted from. */
  now: Date
  activeEntity: string
  onSelectEntity: (entityId: string) => void
  onRetry: () => void
  /** The owner closed or reopened a bill here, so what else counts open bills is out of date. */
  onChanged?: () => void
  pendingDraftObligationIds?: ReadonlySet<number>
}

function StatusChip({
  status,
  direction,
  hasPendingDraft,
}: {
  status?: string
  direction?: "owed" | "waiting" | null
  hasPendingDraft?: boolean
}) {
  const chip = obligationStatusChip({ status, direction, hasPendingDraft })
  const variantClass: Record<StatusChipVariant, string> = {
    "draft-ready":
      "border-approval-border bg-approval text-approval-foreground",
    tracking: "border-confirm-border bg-confirm text-confirm-foreground",
    open: "border-border text-foreground",
    neutral: "border-border text-muted-foreground",
  }

  return (
    <Badge
      variant="outline"
      className={cn(
        "px-2 py-0.5 text-xs font-medium",
        variantClass[chip.variant]
      )}
    >
      {chip.label}
    </Badge>
  )
}

function EntityFilter({
  entities,
  activeEntity,
  onSelectEntity,
  className,
}: {
  entities: readonly FilterEntity[]
  activeEntity: string
  onSelectEntity: (entityId: string) => void
  className?: string
}) {
  return (
    <div
      role="group"
      aria-label="Filter by entity"
      className={cn(
        "inline-flex h-11 items-center rounded-lg border border-border bg-muted/40 p-0.5 text-xs text-muted-foreground",
        className
      )}
    >
      <button
        type="button"
        aria-pressed={activeEntity === "all"}
        onClick={() => onSelectEntity("all")}
        className={cn(
          "inline-flex h-full items-center justify-center rounded-md px-2.5 font-medium transition-all",
          activeEntity === "all"
            ? "bg-background text-foreground shadow-xs"
            : "hover:text-foreground"
        )}
      >
        All
      </button>
      {entities.map((entity) => (
        <button
          key={entity.id}
          type="button"
          aria-pressed={activeEntity === entity.id}
          onClick={() => onSelectEntity(entity.id)}
          className={cn(
            "inline-flex h-full items-center justify-center rounded-md px-2.5 font-medium whitespace-nowrap transition-all",
            activeEntity === entity.id
              ? "bg-background text-foreground shadow-xs"
              : "hover:text-foreground"
          )}
        >
          {entity.name}
        </button>
      ))}
    </div>
  )
}

/** The way to the rows the card leaves out; nothing when it shows them all. */
function MoreLink({
  hidden,
  truncated,
  href,
  className,
}: {
  hidden: number
  truncated: boolean
  href: string
  className?: string
}) {
  if (hidden === 0) return null
  return (
    <Link
      href={href}
      className={cn(
        "inline-flex min-h-11 items-center self-start text-sm underline underline-offset-2",
        className
      )}
    >
      {moreDueText(hidden, truncated)}
    </Link>
  )
}

export function DueSoonCard({
  state,
  now,
  activeEntity,
  onSelectEntity,
  onRetry,
  onChanged,
  pendingDraftObligationIds,
}: DueSoonCardProps) {
  const looksPaid = useLooksPaid(onChanged)
  const readyEntries: DueSoonEntry[] =
    state.status === "ready" ? state.entries : []
  const readyEntities: FilterEntity[] =
    state.status === "ready" ? state.entities : []

  const filtered = filterDueSoon(readyEntries, activeEntity)
  const sorted = sortDueSoon(filtered)
  const desktopRows = limitDueSoon(sorted, DUE_SOON_DESKTOP_LIMIT, now)
  const phoneRows = limitDueSoon(sorted, DUE_SOON_PHONE_LIMIT, now)
  const more = {
    truncated: state.status === "ready" && state.truncated === true,
    href: openLedgerUrl(activeEntity),
  }

  const activeEntityObj = readyEntities.find((e) => e.id === activeEntity)
  const emptyMessage =
    activeEntity !== "all" && activeEntityObj
      ? `Nothing due in the next 90 days for ${activeEntityObj.name}.`
      : readyEntries.length === 0
        ? "No obligations yet."
        : "Nothing due in the next 90 days."

  return (
    <Card role="region" aria-labelledby="due-soon-heading">
      <CardHeader className="flex flex-row items-center justify-between gap-3 space-y-0 pb-3">
        <h2
          id="due-soon-heading"
          className="text-xs font-semibold tracking-wider text-muted-foreground uppercase"
        >
          Due soon · next 90 days
        </h2>
        <div className="flex items-center gap-4">
          {readyEntities.length > 0 ? (
            <div className="hidden sm:block">
              <EntityFilter
                entities={readyEntities}
                activeEntity={activeEntity}
                onSelectEntity={onSelectEntity}
                className="lg:h-[30px]"
              />
            </div>
          ) : null}
          <Link
            href="/ledger"
            className="inline-flex min-h-11 items-center text-xs underline lg:min-h-0"
          >
            Open Ledger
          </Link>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {readyEntities.length > 0 ? (
          <div className="block overflow-x-auto pb-1 sm:hidden">
            <EntityFilter
              entities={readyEntities}
              activeEntity={activeEntity}
              onSelectEntity={onSelectEntity}
            />
          </div>
        ) : null}

        {state.status === "loading" ? (
          <>
            <p role="status" className="sr-only">
              Loading due soon obligations…
            </p>
            <DueSoonSkeleton />
          </>
        ) : null}

        {state.status === "error" ? (
          <>
            <p role="alert" className="text-sm">
              Couldn&apos;t load due soon obligations.
            </p>
            <Button variant="outline" onClick={onRetry} className="self-start">
              Retry
            </Button>
          </>
        ) : null}

        {state.status === "ready" && sorted.length === 0 ? (
          <p role="status" className="text-sm text-muted-foreground">
            {emptyMessage}
          </p>
        ) : null}

        {state.status === "ready" && sorted.length > 0 ? (
          <>
            {/* Desktop table: it fits the wide column at 1280, and scrolls in a narrower one */}
            <div className="hidden overflow-x-auto rounded-lg border border-border md:block">
              <table className="w-full min-w-[540px] text-left text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted/30 text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                    <th scope="col" className="px-3 py-2.5">
                      Obligation
                    </th>
                    <th scope="col" className="px-3 py-2.5">
                      Entity
                    </th>
                    <th scope="col" className="px-3 py-2.5">
                      Due
                    </th>
                    <th scope="col" className="px-3 py-2.5">
                      Source
                    </th>
                    <th scope="col" className="px-3 py-2.5">
                      Status
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {desktopRows.map((row) => {
                    const dueInfo = formatDueText(row.dueAt, now, "long")
                    const sourceUrl = documentSpanUrl(
                      row.source.documentId,
                      row.source.span
                    )
                    const hasDraft = pendingDraftObligationIds?.has(row.id)

                    return (
                      <tr
                        key={row.id}
                        className="transition-colors hover:bg-muted/40"
                      >
                        <td className="px-3 py-1 font-medium text-foreground">
                          <Link
                            href={ledgerObligationUrl(String(row.id))}
                            className="flex min-h-11 flex-col justify-center hover:underline"
                          >
                            <span>{row.action}</span>
                            {row.party ? (
                              <span className="text-xs font-normal text-muted-foreground">
                                {row.party}
                              </span>
                            ) : null}
                          </Link>
                          <LooksPaid
                            row={row}
                            now={now}
                            actions={looksPaid}
                            className="pb-2"
                          />
                        </td>
                        <td className="px-3 py-3 text-muted-foreground">
                          {row.entity.name}
                        </td>
                        <td className="px-3 py-3">
                          <span
                            className={cn(
                              dueInfo.isOverdue
                                ? "font-medium text-destructive"
                                : "text-muted-foreground"
                            )}
                          >
                            {dueInfo.text}
                          </span>
                        </td>
                        <td className="px-3 py-3">
                          <Link
                            href={sourceUrl}
                            aria-label={`View source for ${row.action}`}
                            className="font-medium text-primary underline underline-offset-4 hover:opacity-80"
                          >
                            Source
                          </Link>
                        </td>
                        <td className="px-3 py-3">
                          <StatusChip
                            status="open"
                            direction={row.direction}
                            hasPendingDraft={hasDraft}
                          />
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <MoreLink
              {...more}
              hidden={sorted.length - desktopRows.length}
              className="hidden md:inline-flex lg:min-h-0"
            />

            {/* Phone list: 3 rows and what is due today or tomorrow; the row opens the Ledger item, Source its document */}
            <div className="block md:hidden">
              <ul className="flex flex-col divide-y divide-border">
                {phoneRows.map((row) => {
                  const dueInfo = formatDueText(row.dueAt, now, "short")
                  const sourceUrl = documentSpanUrl(
                    row.source.documentId,
                    row.source.span
                  )

                  return (
                    <li
                      key={row.id}
                      className="flex flex-wrap items-center gap-x-3 py-1 first:pt-0 last:pb-0"
                    >
                      <Link
                        href={ledgerObligationUrl(String(row.id))}
                        className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-3"
                      >
                        <span className="flex min-w-0 flex-col gap-0.5">
                          <span className="truncate text-sm leading-snug font-medium">
                            {row.action}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {row.entity.name}
                          </span>
                        </span>
                        <span
                          className={cn(
                            "shrink-0 text-right text-xs",
                            dueInfo.isOverdue
                              ? "font-medium text-destructive"
                              : "text-muted-foreground"
                          )}
                        >
                          {dueInfo.text}
                        </span>
                      </Link>
                      <Link
                        href={sourceUrl}
                        aria-label={`View source for ${row.action}`}
                        className="inline-flex min-h-11 shrink-0 items-center text-xs text-primary underline underline-offset-4"
                      >
                        Source
                      </Link>
                      <LooksPaid
                        row={row}
                        now={now}
                        actions={looksPaid}
                        className="basis-full pb-1"
                      />
                    </li>
                  )
                })}
              </ul>
              <MoreLink {...more} hidden={sorted.length - phoneRows.length} />
            </div>
          </>
        ) : null}
      </CardContent>
    </Card>
  )
}

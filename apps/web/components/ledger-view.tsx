"use client"

import Link from "next/link"
import * as React from "react"
import { Badge } from "@eido/ui/components/badge"
import { Button, buttonVariants } from "@eido/ui/components/button"
import { LooksPaid } from "@/components/looks-paid"
import { ListSkeleton } from "@/components/skeletons"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@eido/ui/components/table"
import { cn } from "@eido/ui/lib/utils"
import { useLooksPaid } from "@/hooks/use-looks-paid"
import { useRetryOnReturn } from "@/hooks/use-refresh-on-return"
import {
  loadLedgerObligations,
  parseObligationParam,
  type ObligationItem,
  type ObligationStatusFilter,
} from "@/lib/ledger"
import {
  formatDueText,
  loadEntities,
  obligationStatusChip,
  type FilterEntity,
  type StatusChipVariant,
} from "@/lib/today-due-soon"
import { buildViewerUrl } from "@/lib/viewer-url"

export interface LedgerViewProps {
  initialEntity?: string
  initialStatus?: string
  /** The `obligation` address parameter: the row to scroll to and mark. */
  initialObligation?: string
  now?: Date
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
        "inline-flex h-[34px] items-center rounded-lg border border-border bg-muted/40 p-0.5 text-xs text-muted-foreground",
        className
      )}
    >
      <button
        type="button"
        aria-pressed={activeEntity === "all"}
        onClick={() => onSelectEntity("all")}
        className={cn(
          "inline-flex h-full min-h-[30px] items-center justify-center rounded-md px-2.5 font-medium transition-all",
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
            "inline-flex h-full min-h-[30px] items-center justify-center rounded-md px-2.5 font-medium whitespace-nowrap transition-all",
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

const STATUS_OPTIONS: readonly {
  value: ObligationStatusFilter
  label: string
}[] = [
  { value: "all", label: "All" },
  { value: "open", label: "Open" },
  { value: "done", label: "Done" },
  { value: "dismissed", label: "Dismissed" },
]

function StatusFilter({
  activeStatus,
  onSelectStatus,
  className,
}: {
  activeStatus: ObligationStatusFilter
  onSelectStatus: (status: ObligationStatusFilter) => void
  className?: string
}) {
  return (
    <div
      role="group"
      aria-label="Filter by status"
      className={cn(
        "inline-flex h-[34px] items-center rounded-lg border border-border bg-muted/40 p-0.5 text-xs text-muted-foreground",
        className
      )}
    >
      {STATUS_OPTIONS.map(({ value, label }) => (
        <button
          key={value}
          type="button"
          aria-pressed={activeStatus === value}
          onClick={() => onSelectStatus(value)}
          className={cn(
            "inline-flex h-full min-h-[30px] items-center justify-center rounded-md px-2.5 font-medium whitespace-nowrap transition-all",
            activeStatus === value
              ? "bg-background text-foreground shadow-xs"
              : "hover:text-foreground"
          )}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

/** Ring and tint of the row the address points at, as the focused rows on Replies owed. */
const FOCUSED_ROW_CLASS = "bg-muted/60 ring-2 ring-ring ring-inset"

function getLedgerUrl(
  entity: string,
  status: ObligationStatusFilter,
  obligation: string | undefined
): string {
  const params = new URLSearchParams()
  if (obligation !== undefined) params.set("obligation", obligation)
  if (entity && entity !== "all") params.set("entity", entity)
  if (status && status !== "all") params.set("status", status)
  const query = params.toString()
  return query ? `/ledger?${query}` : "/ledger"
}

export function LedgerView({
  initialEntity = "all",
  initialStatus = "all",
  initialObligation,
  now = new Date(),
}: LedgerViewProps) {
  const focusId = parseObligationParam(initialObligation)
  // The obligation the address points at. undefined while it is looked up, null when it does
  // not exist (so the page says so); a failed lookup leaves the list unmarked.
  const [focusItem, setFocusItem] = React.useState<
    ObligationItem | null | undefined
  >(focusId === null ? null : undefined)
  const [focusLookupDone, setFocusLookupDone] = React.useState<boolean>(
    typeof focusId !== "number"
  )
  const [activeEntity, setActiveEntity] = React.useState<string>(initialEntity)
  const [activeStatus, setActiveStatus] =
    React.useState<ObligationStatusFilter>(
      (initialStatus as ObligationStatusFilter) || "all"
    )
  const [entities, setEntities] = React.useState<FilterEntity[]>([])
  const [obligations, setObligations] = React.useState<ObligationItem[]>([])
  const [nextOffset, setNextOffset] = React.useState<number | null>(null)
  const [loading, setLoading] = React.useState<boolean>(true)
  const [loadingMore, setLoadingMore] = React.useState<boolean>(false)
  const [error, setError] = React.useState<string | null>(null)
  const [refreshKey, setRefreshKey] = React.useState<number>(0)

  const looksPaid = useLooksPaid()
  /** The row's status, with a bill marked as paid here already done. */
  const statusOf = (row: ObligationItem) =>
    looksPaid.markOf(row)?.status === "paid" ? "done" : row.status

  const retry = React.useCallback(() => setRefreshKey((k) => k + 1), [])
  useRetryOnReturn(error !== null, retry)

  // The entities, read again with a retry: they failed with the list
  React.useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      const res = await loadEntities(controller.signal)
      if (res.status === "ok") {
        setEntities(res.entities)
      }
    })()
    return () => controller.abort()
  }, [refreshKey])

  // Look the focused obligation up by id, so it is found whatever page the list holds it on
  React.useEffect(() => {
    if (typeof focusId !== "number") return
    const controller = new AbortController()
    void (async () => {
      const res = await loadLedgerObligations(controller.signal, {
        id: focusId,
      })
      if (res.status === "ok") {
        setFocusItem(res.data.obligations[0] ?? null)
      }
      setFocusLookupDone(true)
    })()
    return () => controller.abort()
  }, [focusId, refreshKey])

  // Fetch obligations whenever filters or refreshKey change
  React.useEffect(() => {
    if (!focusLookupDone) return
    const controller = new AbortController()

    void (async () => {
      setLoading(true)
      setError(null)
      const res = await loadLedgerObligations(controller.signal, {
        entity: activeEntity,
        status: activeStatus,
        limit: 50,
        offset: 0,
      })

      if (res.status === "ok") {
        let rows = res.data.obligations
        let next = res.data.nextOffset
        // Page on until the focused row is loaded, when the filters let it appear at all
        const target = focusItem
        if (target) {
          const listed = (list: readonly ObligationItem[]) =>
            list.some((row) => row.id === target.id)
          const reachable =
            (activeEntity === "all" || activeEntity === target.entity.id) &&
            (activeStatus === "all" || activeStatus === target.status)
          while (reachable && next !== null && !listed(rows)) {
            const more = await loadLedgerObligations(controller.signal, {
              entity: activeEntity,
              status: activeStatus,
              limit: 50,
              offset: next,
            })
            if (more.status !== "ok") break
            rows = [...rows, ...more.data.obligations]
            next = more.data.nextOffset
          }
        }
        setObligations(rows)
        setNextOffset(next)
      } else if (res.status === "unauthenticated") {
        setError("Unauthenticated")
      } else {
        setError(res.message)
      }
      setLoading(false)
    })()

    return () => controller.abort()
  }, [activeEntity, activeStatus, refreshKey, focusLookupDone, focusItem])

  const handleSelectEntity = React.useCallback((entityId: string) => {
    setActiveEntity(entityId)
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href)
      if (entityId && entityId !== "all") {
        url.searchParams.set("entity", entityId)
      } else {
        url.searchParams.delete("entity")
      }
      window.history.replaceState({}, "", url.toString())
    }
  }, [])

  const handleSelectStatus = React.useCallback(
    (status: ObligationStatusFilter) => {
      setActiveStatus(status)
      if (typeof window !== "undefined") {
        const url = new URL(window.location.href)
        if (status && status !== "all") {
          url.searchParams.set("status", status)
        } else {
          url.searchParams.delete("status")
        }
        window.history.replaceState({}, "", url.toString())
      }
    },
    []
  )

  const handleLoadMore = React.useCallback(async () => {
    if (nextOffset === null || loadingMore) return
    setLoadingMore(true)
    const controller = new AbortController()
    const res = await loadLedgerObligations(controller.signal, {
      entity: activeEntity,
      status: activeStatus,
      limit: 50,
      offset: nextOffset,
    })

    if (res.status === "ok") {
      setObligations((prev) => [...prev, ...res.data.obligations])
      setNextOffset(res.data.nextOffset)
    }
    setLoadingMore(false)
  }, [activeEntity, activeStatus, nextOffset, loadingMore])

  const currentLedgerUrl = getLedgerUrl(
    activeEntity,
    activeStatus,
    initialObligation
  )
  const focusedRowId =
    focusItem && obligations.some((row) => row.id === focusItem.id)
      ? focusItem.id
      : null
  const focusMissing = focusId !== undefined && focusItem === null

  // Bring the focused row on screen once it is rendered. Both the table and the phone list
  // carry the id; the hidden one is a no-op.
  const scrolledTo = React.useRef<number | null>(null)
  React.useEffect(() => {
    if (loading || focusedRowId === null || scrolledTo.current === focusedRowId)
      return
    scrolledTo.current = focusedRowId
    for (const el of document.querySelectorAll(
      `[data-obligation-row="${focusedRowId}"]`
    )) {
      el.scrollIntoView?.({ block: "center" })
    }
  }, [loading, focusedRowId])
  const isFiltered = activeEntity !== "all" || activeStatus !== "all"

  return (
    <div className="flex flex-col gap-6">
      {/* Header */}
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              Ledger
            </h1>
            <p className="text-sm text-muted-foreground">
              Tracking and obligations across all entities.
            </p>
          </div>
          {/* On a phone the row of views below is the way to these */}
          <div className="hidden items-center gap-2 md:flex">
            <Link
              href="/ledger/replies"
              className={cn(
                buttonVariants({ variant: "outline", size: "sm" }),
                "min-h-[44px] px-3 font-medium"
              )}
            >
              Replies owed
            </Link>
            <Link
              href="/ledger/transactions"
              className={cn(
                buttonVariants({ variant: "outline", size: "sm" }),
                "min-h-[44px] px-3 font-medium"
              )}
            >
              Transactions
            </Link>
          </div>
        </div>

        {/* Sub-nav */}
        <div
          className="-mx-4 flex items-center gap-1.5 overflow-x-auto px-4 md:mx-0 md:px-0"
          role="navigation"
          aria-label="Ledger views"
        >
          <Link
            href="/ledger"
            className={cn(
              buttonVariants({ variant: "secondary", size: "sm" }),
              "min-h-11 shrink-0 px-3 text-xs md:min-h-8"
            )}
          >
            Obligations
          </Link>
          <Link
            href="/ledger/replies"
            className={cn(
              buttonVariants({ variant: "ghost", size: "sm" }),
              "min-h-11 shrink-0 px-3 text-xs md:min-h-8"
            )}
          >
            Replies owed
          </Link>
          <Link
            href="/ledger/transactions"
            className={cn(
              buttonVariants({ variant: "ghost", size: "sm" }),
              "min-h-11 shrink-0 px-3 text-xs md:min-h-8"
            )}
          >
            Transactions
          </Link>
          <Link
            href="/documents"
            className={cn(
              buttonVariants({ variant: "ghost", size: "sm" }),
              "min-h-11 shrink-0 px-3 text-xs md:hidden"
            )}
          >
            Documents
          </Link>
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="flex flex-wrap items-center gap-3">
        <EntityFilter
          entities={entities}
          activeEntity={activeEntity}
          onSelectEntity={handleSelectEntity}
        />
        <StatusFilter
          activeStatus={activeStatus}
          onSelectStatus={handleSelectStatus}
        />
      </div>

      {focusMissing && !loading ? (
        <p
          role="status"
          className="rounded-lg border border-border p-3 text-sm text-muted-foreground"
        >
          That obligation was not found.
        </p>
      ) : null}

      {/* Content States */}
      {loading ? (
        <div className="flex flex-col gap-3">
          <p role="status" className="sr-only">
            Loading ledger obligations…
          </p>
          <ListSkeleton />
        </div>
      ) : error ? (
        <div
          role="alert"
          className="flex flex-col gap-3 rounded-lg border border-border p-4"
        >
          <p className="text-sm text-destructive">
            Couldn&apos;t load ledger obligations.
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={retry}
            className="min-h-[44px] self-start"
          >
            Retry
          </Button>
        </div>
      ) : obligations.length === 0 ? (
        <div className="rounded-lg border border-border p-6 text-center">
          <p role="status" className="text-sm text-muted-foreground">
            {isFiltered
              ? "No obligations match the selected filters."
              : "No obligations found."}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {/* Desktop Table (≥768px / 1280px) */}
          <div className="hidden rounded-lg border border-border md:block">
            <Table>
              <TableHeader>
                <TableRow className="border-b border-border bg-muted/30 text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                  <TableHead scope="col" className="px-4 py-3">
                    Obligation
                  </TableHead>
                  <TableHead scope="col" className="px-4 py-3">
                    Entity
                  </TableHead>
                  <TableHead scope="col" className="px-4 py-3">
                    Due
                  </TableHead>
                  <TableHead scope="col" className="px-4 py-3">
                    Source
                  </TableHead>
                  <TableHead scope="col" className="px-4 py-3">
                    Status
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {obligations.map((row) => {
                  const dueInfo = row.dueAt
                    ? formatDueText(row.dueAt, now, "long")
                    : { text: "No due date", isOverdue: false }
                  const sourceViewerUrl = buildViewerUrl(
                    row.source.documentId,
                    row.source.span,
                    currentLedgerUrl
                  )

                  return (
                    <TableRow
                      key={row.id}
                      data-obligation-row={row.id}
                      aria-current={
                        row.id === focusedRowId ? "true" : undefined
                      }
                      className={cn(
                        row.id === focusedRowId && FOCUSED_ROW_CLASS
                      )}
                    >
                      <TableCell className="px-4 py-3 font-medium whitespace-normal text-foreground">
                        <div className="flex flex-col">
                          <span>{row.action}</span>
                          {row.party ? (
                            <span className="text-xs font-normal text-muted-foreground">
                              {row.party}
                            </span>
                          ) : null}
                        </div>
                        <LooksPaid
                          row={row}
                          now={now}
                          actions={looksPaid}
                          className="pt-1"
                        />
                      </TableCell>
                      <TableCell className="px-4 py-3 text-muted-foreground">
                        {row.entity.name}
                      </TableCell>
                      <TableCell className="px-4 py-3">
                        <span
                          className={cn(
                            dueInfo.isOverdue
                              ? "font-medium text-destructive"
                              : "text-muted-foreground"
                          )}
                        >
                          {dueInfo.text}
                        </span>
                      </TableCell>
                      <TableCell className="px-4 py-3 whitespace-normal">
                        <Link
                          href={sourceViewerUrl}
                          aria-label={`View source for ${row.action}`}
                          className="font-medium text-primary underline underline-offset-4 hover:opacity-80"
                        >
                          {row.source.title || "Source"}
                        </Link>
                      </TableCell>
                      <TableCell className="px-4 py-3">
                        <StatusChip
                          status={statusOf(row)}
                          direction={row.direction}
                          hasPendingDraft={row.hasDraftIntent}
                        />
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </div>

          {/* Phone List (<768px / 375px) */}
          <div className="block md:hidden">
            <ul className="flex flex-col divide-y divide-border rounded-lg border border-border p-2">
              {obligations.map((row) => {
                const dueInfo = row.dueAt
                  ? formatDueText(row.dueAt, now, "short")
                  : { text: "No due date", isOverdue: false }
                const sourceViewerUrl = buildViewerUrl(
                  row.source.documentId,
                  row.source.span,
                  currentLedgerUrl
                )

                return (
                  <li
                    key={row.id}
                    data-obligation-row={row.id}
                    aria-current={row.id === focusedRowId ? "true" : undefined}
                    className={cn(
                      "flex min-h-[44px] flex-col justify-center gap-1.5 px-2 py-3 first:pt-1 last:pb-1",
                      row.id === focusedRowId && FOCUSED_ROW_CLASS
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-sm leading-snug font-medium text-foreground">
                        {row.action}
                      </span>
                      <span
                        className={cn(
                          "shrink-0 text-xs",
                          dueInfo.isOverdue
                            ? "font-medium text-destructive"
                            : "text-muted-foreground"
                        )}
                      >
                        {dueInfo.text}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-1.5 text-muted-foreground">
                        <span>{row.entity.name}</span>
                        <span>·</span>
                        <Link
                          href={sourceViewerUrl}
                          aria-label={`View source for ${row.action}`}
                          className="text-primary underline underline-offset-4"
                        >
                          Source
                        </Link>
                      </div>
                      <StatusChip
                        status={statusOf(row)}
                        direction={row.direction}
                        hasPendingDraft={row.hasDraftIntent}
                      />
                    </div>
                    <LooksPaid row={row} now={now} actions={looksPaid} />
                  </li>
                )
              })}
            </ul>
          </div>

          {/* Pagination: Load more */}
          {nextOffset !== null ? (
            <div className="flex justify-center pt-2">
              <Button
                variant="outline"
                onClick={() => {
                  void handleLoadMore()
                }}
                disabled={loadingMore}
                className="min-h-[44px] px-6"
              >
                {loadingMore ? "Loading more…" : "Load more"}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}

"use client"

import Link from "next/link"

import { ToggleGroup, ToggleGroupItem } from "@eido/ui/components/toggle-group"
import { cn } from "@eido/ui/lib/utils"
import { DaySection, DaySkeleton, ReadProblem } from "@/components/day-section"
import { LooksPaid } from "@/components/looks-paid"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { useLooksPaid } from "@/hooks/use-looks-paid"
import { ledgerObligationUrl } from "@/lib/today-brief"
import {
  documentSpanUrl,
  DUE_SOON_LIMIT,
  filterDueSoon,
  formatDueText,
  limitDueSoon,
  moreDueText,
  openLedgerUrl,
  sortDueSoon,
  type DueSoonState,
  type FilterEntity,
} from "@/lib/today-due-soon"

/** Which business, or the owner's own, the list is about. */
function EntityFilter({
  entities,
  activeEntity,
  onSelectEntity,
}: {
  entities: readonly FilterEntity[]
  activeEntity: string
  onSelectEntity: (entityId: string) => void
}) {
  return (
    <div className="-mx-1 overflow-x-auto px-1 py-1">
      <ToggleGroup
        aria-label="Filter by entity"
        variant="outline"
        spacing={0}
        value={[activeEntity]}
        onValueChange={(next) => {
          // Pressing the one that is on would leave none: it stays on.
          const [picked] = next
          if (typeof picked === "string") onSelectEntity(picked)
        }}
      >
        {[{ id: "all", name: "All" }, ...entities].map(({ id, name }) => (
          <ToggleGroupItem
            key={id}
            value={id}
            className="min-h-11 px-3! text-sm whitespace-nowrap"
          >
            {name}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  )
}

/** What is due in the next 90 days, soonest first, for one business or all of them. */
export function DueSoonSection({
  state,
  now,
  activeEntity,
  onSelectEntity,
  onRetry,
  onChanged,
}: {
  state: DueSoonState
  /** Any moment of the day the rows are counted from. */
  now: Date
  activeEntity: string
  onSelectEntity: (entityId: string) => void
  onRetry: () => void
  /** The owner closed or reopened a bill here, so what else counts open bills is out of date. */
  onChanged?: () => void
}) {
  const looksPaid = useLooksPaid(onChanged)
  const entries = state.status === "ready" ? state.entries : []
  const entities = state.status === "ready" ? state.entities : []
  // The business picked last time may be gone: everything is shown then, as the filter says.
  const picked = entities.find((entity) => entity.id === activeEntity)
  const active = picked?.id ?? "all"

  const sorted = sortDueSoon(filterDueSoon(entries, active))
  const rows = limitDueSoon(sorted, DUE_SOON_LIMIT, now)
  const hidden = sorted.length - rows.length

  return (
    <DaySection
      title="Due soon"
      aside={
        <Link
          href={openLedgerUrl(active)}
          className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
        >
          {hidden > 0
            ? moreDueText(
                hidden,
                state.status === "ready" && state.truncated === true
              )
            : "Bills and dates"}
        </Link>
      }
    >
      {entities.length > 0 ? (
        <EntityFilter
          entities={entities}
          activeEntity={active}
          onSelectEntity={onSelectEntity}
        />
      ) : null}
      {state.status === "loading" ? (
        <>
          <p role="status" className="sr-only">
            Loading what is due…
          </p>
          <DaySkeleton rows={3} />
        </>
      ) : null}
      {state.status === "error" ? (
        <ReadProblem text="Couldn't load what is due." onRetry={onRetry} />
      ) : null}
      {state.status === "ready" && sorted.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          {picked === undefined
            ? "Nothing due in the next 90 days."
            : `Nothing due in the next 90 days for ${picked.name}.`}
        </p>
      ) : null}
      {rows.length > 0 ? (
        <ThingRows>
          {rows.map((row) => {
            const due = formatDueText(row.dueAt, now, "short")
            return (
              <li key={row.id}>
                <ThingRow
                  title={
                    <Link
                      href={ledgerObligationUrl(String(row.id))}
                      className="underline-offset-4 hover:underline"
                    >
                      {row.action}
                    </Link>
                  }
                  detail={[
                    row.party,
                    row.entity.name,
                    row.direction === "waiting" ? "waiting on them" : null,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                >
                  <span
                    className={cn(
                      "shrink-0 text-sm tabular-nums",
                      due.isOverdue
                        ? "font-medium text-destructive"
                        : "text-muted-foreground"
                    )}
                  >
                    {due.text}
                  </span>
                  <Link
                    href={documentSpanUrl(
                      row.source.documentId,
                      row.source.span
                    )}
                    aria-label={`View source for ${row.action}`}
                    className="inline-flex min-h-11 shrink-0 items-center text-sm underline underline-offset-4"
                  >
                    Source
                  </Link>
                </ThingRow>
                <LooksPaid
                  row={row}
                  now={now}
                  actions={looksPaid}
                  className="pb-2"
                />
              </li>
            )
          })}
        </ThingRows>
      ) : null}
    </DaySection>
  )
}

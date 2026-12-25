"use client"

import * as React from "react"
import { BillDetail } from "@/components/bill-detail"
import {
  BillActions,
  BillFailure,
  BillMark,
  BillStatus,
} from "@/components/bill-row"
import { ReadProblem } from "@/components/day-section"
import {
  BusinessFilter,
  FilterPills,
  LinkRow,
  ListNote,
  LoadingRows,
  LoadMore,
  RowLink,
} from "@/components/list-parts"
import { LooksPaid } from "@/components/looks-paid"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { useBusinesses } from "@/hooks/use-businesses"
import { useLooksPaid } from "@/hooks/use-looks-paid"
import { usePages } from "@/hooks/use-pages"
import { useWorkChanged } from "@/hooks/use-work-changed"
import {
  loadLedgerObligations,
  parseObligationParam,
  parseStatusParam,
  STATUS_FILTERS,
  type ObligationItem,
  type ObligationStatusFilter,
} from "@/lib/ledger"
import { thingHref } from "@/lib/things"
import { documentParams } from "@/lib/viewer-url"

export interface LedgerViewProps {
  initialEntity?: string
  initialStatus?: string
  /** The `obligation` address parameter: the one to open above the list. */
  initialObligation?: string
  now?: Date
}

const STATUS_LABELS: Readonly<Record<ObligationStatusFilter, string>> = {
  all: "All",
  open: "Open",
  done: "Done",
  dismissed: "Dismissed",
}

function LedgerRows({
  rows,
  now,
  onChanged,
}: {
  rows: readonly ObligationItem[]
  now: Date
  /** One was closed or opened again here. */
  onChanged: () => void
}) {
  const actions = useLooksPaid(onChanged)
  return (
    <ThingRows aria-label="Bills and dates">
      {rows.map((row) => (
        <LinkRow key={row.id}>
          <ThingRow
            mark={<BillMark row={row} actions={actions} now={now} />}
            title={
              <RowLink
                href={thingHref(
                  "bills",
                  { obligation: String(row.id) },
                  { full: true }
                )}
              >
                {row.action}
              </RowLink>
            }
            detail={
              <>
                {row.party === null ? null : `${row.party}, `}
                <BillStatus row={row} actions={actions} now={now} />
                {` · ${row.entity.name} · `}
                <RowLink
                  aria-label={`Source of ${row.action}`}
                  className="relative z-1 inline-block py-1 underline after:hidden"
                  href={thingHref(
                    "document",
                    documentParams(row.source.documentId, row.source.span)
                  )}
                >
                  {row.source.title ?? "Source"}
                </RowLink>
              </>
            }
          >
            <BillActions row={row} actions={actions} />
          </ThingRow>
          <LooksPaid
            row={row}
            now={now}
            actions={actions}
            hintOnly
            className="relative z-1 pb-2 pl-6.5"
          />
          <BillFailure row={row} actions={actions} />
        </LinkRow>
      ))}
    </ThingRows>
  )
}

/** Everything in the ledger, full size: replies too, and what was closed. */
export function LedgerView({
  initialEntity = "all",
  initialStatus,
  initialObligation,
  now = new Date(),
}: LedgerViewProps) {
  const opened = parseObligationParam(initialObligation)
  const [entity, setEntity] = React.useState(initialEntity)
  const [status, setStatus] = React.useState(parseStatusParam(initialStatus))
  const businesses = useBusinesses()
  const { state, retry, reload, loadMore } = usePages<
    ObligationItem,
    undefined
  >(`${entity} ${status}`, async (offset, signal) => {
    const result = await loadLedgerObligations(signal, {
      entity,
      status,
      limit: 50,
      offset,
    })
    return result.status === "ok"
      ? {
          status: "ok",
          page: {
            rows: result.data.obligations,
            nextOffset: result.data.nextOffset,
            extra: undefined,
          },
        }
      : result
  })
  const changed = useWorkChanged(reload)

  return (
    <div className="@container flex flex-col gap-4">
      {opened === undefined ? null : (
        <section
          aria-label="The one you opened"
          className="rounded-xl border p-4"
        >
          <BillDetail id={opened} asTitle={false} now={now} />
        </section>
      )}
      <div className="flex flex-wrap gap-3">
        <FilterPills
          label="Status"
          value={status}
          options={STATUS_FILTERS.map((value) => ({
            value,
            label: STATUS_LABELS[value],
          }))}
          onChange={(next) => setStatus(parseStatusParam(next))}
        />
        <BusinessFilter
          businesses={businesses}
          value={entity}
          onChange={setEntity}
        />
      </div>
      {state.status === "loading" ? (
        <LoadingRows label="Loading bills and dates…" rows={6} />
      ) : state.status !== "ready" ? (
        <ReadProblem
          text="Couldn't load your bills and dates."
          onRetry={retry}
        />
      ) : state.page.rows.length === 0 ? (
        <ListNote>
          {entity === "all" && status === "all"
            ? "No bills or dates yet."
            : entity === "all" && status === "open"
              ? "No open bills or dates."
              : "Nothing here with these filters."}
        </ListNote>
      ) : (
        <>
          {/* The one opened is above; twice on a page, its two buttons could disagree. */}
          <LedgerRows
            now={now}
            rows={state.page.rows.filter((row) => row.id !== opened)}
            onChanged={changed}
          />
          <LoadMore
            more={state.more}
            hasNext={state.page.nextOffset !== null}
            onLoadMore={loadMore}
          />
        </>
      )}
    </div>
  )
}

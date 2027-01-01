"use client"

import * as React from "react"
import {
  BillActions,
  BillFailure,
  BillMark,
  BillStatus,
} from "@/components/bill-row"
import { BillLine } from "@/components/bill-line"
import { ReadProblem } from "@/components/day-section"
import {
  CardFoot,
  LinkRow,
  ListNote,
  LoadingRows,
  OpenButton,
  RowLink,
} from "@/components/list-parts"
import { LooksPaid } from "@/components/looks-paid"
import { ThingRow, ThingRows } from "@/components/things/marks"
import { useLooksPaid } from "@/hooks/use-looks-paid"
import { usePages } from "@/hooks/use-pages"
import { useWorkChanged } from "@/hooks/use-work-changed"
import { nextBills } from "@/lib/bill-line"
import { loadBills, type ObligationItem } from "@/lib/ledger"
import { thingHref } from "@/lib/things"

const ROWS = 3

/** The next dates on a line, and the few bills behind them. */
export function BillsCard({
  entity,
  now = new Date(),
}: {
  entity?: string
  now?: Date
}) {
  const { state, retry, reload } = usePages<
    ObligationItem,
    readonly ObligationItem[]
  >(entity ?? "all", async (_offset, signal) => {
    const result = await loadBills(signal, now, entity)
    return result.status === "ok"
      ? {
          status: "ok",
          page: {
            rows: result.open,
            nextOffset: null,
            extra: result.paidAhead,
          },
        }
      : result
  })
  const actions = useLooksPaid(useWorkChanged(reload))

  if (state.status === "loading")
    return <LoadingRows label="Loading bills…" rows={3} />
  if (state.status !== "ready")
    return <ReadProblem text="Couldn't load your bills." onRetry={retry} />

  const { rows: open, extra: paidAhead } = state.page
  const rows = nextBills(open, now, ROWS)
  const hidden = open.length - rows.length
  return (
    <div className="@container flex flex-col gap-2">
      <BillLine
        today={now}
        bills={[...open, ...paidAhead].flatMap((row) =>
          row.dueAt === null
            ? []
            : [
                {
                  id: row.id,
                  name: row.action,
                  dueAt: row.dueAt,
                  paid: actions.stateOf(row).status === "done",
                },
              ]
        )}
      />
      {rows.length === 0 ? (
        <ListNote>No open bills or dates.</ListNote>
      ) : (
        <ThingRows aria-label="Next bills and dates">
          {rows.map((row) => (
            <LinkRow key={row.id}>
              <ThingRow
                mark={<BillMark row={row} actions={actions} now={now} />}
                title={
                  <RowLink
                    href={thingHref("bills", { obligation: String(row.id) })}
                  >
                    {row.action}
                  </RowLink>
                }
                detail={
                  <>
                    {row.party === null ? null : `${row.party}, `}
                    <BillStatus
                      row={row}
                      actions={actions}
                      now={now}
                      form="short"
                    />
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
      )}
      <CardFoot>
        <OpenButton
          kind="bills"
          params={
            entity === undefined
              ? { status: "open" }
              : { status: "open", entity }
          }
        >
          {hidden > 0 ? `${String(hidden)} more` : "All bills and dates"}
        </OpenButton>
      </CardFoot>
    </div>
  )
}

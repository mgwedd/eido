"use client"

import Link from "next/link"
import {
  amountOf,
  BillButton,
  BillFailure,
  BillStatus,
} from "@/components/bill-row"
import { ReadProblem } from "@/components/day-section"
import { Facts, ListNote, LoadingRows } from "@/components/list-parts"
import { LooksPaid } from "@/components/looks-paid"
import { useThingTitle } from "@/components/things/context"
import { useLooksPaid } from "@/hooks/use-looks-paid"
import { usePages } from "@/hooks/use-pages"
import { useWorkChanged } from "@/hooks/use-work-changed"
import { loadLedgerObligations, type ObligationItem } from "@/lib/ledger"
import { thingHref } from "@/lib/things"
import { documentParams } from "@/lib/viewer-url"

/** One bill or date, as an address or a row opened it. `id` is null when the address names none. */
export function BillDetail({
  id,
  asTitle,
  now,
}: {
  id: number | null
  /** The card is about this one, so its name is the card's. */
  asTitle: boolean
  now: Date
}) {
  const { state, retry, reload } = usePages<ObligationItem, undefined>(
    String(id),
    async (_offset, signal) => {
      if (id === null)
        return {
          status: "ok",
          page: { rows: [], nextOffset: null, extra: undefined },
        }
      const result = await loadLedgerObligations(signal, { id })
      return result.status === "ok"
        ? {
            status: "ok",
            page: {
              rows: result.data.obligations,
              nextOffset: null,
              extra: undefined,
            },
          }
        : result
    }
  )
  const actions = useLooksPaid(useWorkChanged(reload))
  const row = state.status === "ready" ? state.page.rows[0] : undefined
  useThingTitle(asTitle ? (row?.action ?? null) : null)

  if (state.status === "loading")
    return <LoadingRows label="Loading…" rows={2} />
  if (state.status !== "ready")
    return <ReadProblem text="Couldn't load this bill." onRetry={retry} />
  if (row === undefined) return <ListNote>This bill is gone.</ListNote>

  const amount = amountOf(row)
  return (
    <div className="flex flex-col gap-3">
      {asTitle ? null : (
        <h3 className="font-medium break-words">{row.action}</h3>
      )}
      <Facts>
        {amount === null ? null : (
          <>
            <dt>Amount</dt>
            <dd className="font-medium tabular-nums">{amount}</dd>
          </>
        )}
        <dt>Due</dt>
        <dd>
          <BillStatus row={row} actions={actions} now={now} />
        </dd>
        {row.party === null ? null : (
          <>
            <dt>Who</dt>
            <dd>{row.party}</dd>
          </>
        )}
        <dt>Business</dt>
        <dd>{row.entity.name}</dd>
        <dt>From</dt>
        <dd>
          <Link
            href={thingHref(
              "document",
              documentParams(row.source.documentId, row.source.span)
            )}
            className="underline underline-offset-4"
          >
            {row.source.title ?? "The document"}
          </Link>
        </dd>
      </Facts>
      <LooksPaid row={row} now={now} actions={actions} hintOnly />
      <div className="flex">
        <BillButton row={row} actions={actions} />
      </div>
      <BillFailure row={row} actions={actions} />
    </div>
  )
}

"use client"

import { BillDetail } from "@/components/bill-detail"
import { BillsCard as Bills } from "@/components/bills-card"
import { CardFoot, OpenButton } from "@/components/list-parts"
import { LedgerView } from "@/components/ledger-view"
import type { ThingProps } from "@/components/things/context"
import { parseObligationParam } from "@/lib/ledger"

export default function BillsCard({ params, size }: ThingProps) {
  const { entity, status, obligation } = params
  if (size === "full")
    return (
      <LedgerView
        key={JSON.stringify([entity, status, obligation])}
        initialEntity={entity}
        initialStatus={status}
        initialObligation={obligation}
      />
    )
  const opened = parseObligationParam(obligation)
  if (opened === undefined) return <Bills entity={entity} />
  return (
    <div className="flex flex-col gap-3">
      <BillDetail id={opened} asTitle now={new Date()} />
      <CardFoot>
        <OpenButton kind="bills" full={false}>
          All bills and dates
        </OpenButton>
      </CardFoot>
    </div>
  )
}

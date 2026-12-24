"use client"

import { LedgerView } from "@/components/ledger-view"
import type { ThingProps } from "@/components/things/context"

export default function BillsCard({ params }: ThingProps) {
  return (
    <LedgerView
      initialEntity={params["entity"]}
      initialStatus={params["status"]}
      initialObligation={params["obligation"]}
    />
  )
}

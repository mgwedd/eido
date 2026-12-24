"use client"

import { TransactionsView } from "@/components/transactions-view"
import type { ThingProps } from "@/components/things/context"

export default function MoneyCard({ params }: ThingProps) {
  return (
    <TransactionsView
      initialEntity={params["entity"]}
      initialAccount={params["account"]}
    />
  )
}

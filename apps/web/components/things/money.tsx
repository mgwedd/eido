"use client"

import type { ThingProps } from "@/components/things/context"
import { TransactionsView } from "@/components/transactions-view"

export default function MoneyCard({ params, size }: ThingProps) {
  const { entity, account } = params
  return (
    <TransactionsView
      key={JSON.stringify([entity, account])}
      initialEntity={entity}
      initialAccount={account}
      size={size}
    />
  )
}

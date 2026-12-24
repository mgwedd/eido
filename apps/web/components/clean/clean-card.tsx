"use client"

import * as React from "react"
import type { GateCleanShare } from "@eido/schemas"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@eido/ui/components/tabs"
import { CleanAnswer } from "@/components/clean/clean-answer"
import { CleanShare } from "@/components/clean/clean-share"
import { useCleaner } from "@/hooks/use-cleaner"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { loadSaved } from "@/lib/clean/api"

/** Clean a text before it is shared, and put the real details back into the answer. */
export default function CleanCard() {
  const cleaner = useCleaner()
  const [shares, setShares] = React.useState<GateCleanShare[] | undefined>(
    undefined
  )
  // Another device may have saved or deleted a text, so the list is read again on every return.
  const refresh = React.useCallback(() => {
    void loadSaved().then((outcome) => {
      if (outcome.kind === "ok") setShares(outcome.value.shares)
    })
  }, [])
  React.useEffect(refresh, [refresh])
  useRefreshOnReturn(refresh)

  return (
    <Tabs defaultValue="share" className="@container gap-4">
      <TabsList>
        <TabsTrigger value="share">Clean</TabsTrigger>
        <TabsTrigger value="answer">Bring back</TabsTrigger>
      </TabsList>
      <TabsContent value="share" className="flex flex-col gap-4">
        <CleanShare cleaner={cleaner} onShares={setShares} />
      </TabsContent>
      <TabsContent value="answer">
        <CleanAnswer open={cleaner.open} shares={shares} onShares={setShares} />
      </TabsContent>
    </Tabs>
  )
}

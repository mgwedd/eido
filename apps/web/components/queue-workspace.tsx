"use client"

import * as React from "react"
import { QueueView } from "@/components/queue-view"
import { RequestBox } from "@/components/request-box"

/** The request box above the waiting list. A proposal remounts the list so it reloads. */
export function QueueWorkspace({ initialId }: { initialId?: string }) {
  const [loads, setLoads] = React.useState(0)
  return (
    <>
      <RequestBox onProposed={() => setLoads((count) => count + 1)} />
      <QueueView key={loads} initialId={loads === 0 ? initialId : undefined} />
    </>
  )
}

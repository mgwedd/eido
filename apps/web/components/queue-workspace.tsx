"use client"

import * as React from "react"
import { QueueView } from "@/components/queue-view"
import { RequestBox } from "@/components/request-box"

/**
 * The request box above the waiting list. A proposal remounts the list so it reloads, with the new
 * card open: it is what the owner just asked for.
 */
export function QueueWorkspace({ initialId }: { initialId?: string }) {
  const [list, setList] = React.useState({ loads: 0, openId: initialId })
  return (
    <>
      <RequestBox
        onProposed={(waitingId) =>
          setList(({ loads }) => ({ loads: loads + 1, openId: waitingId }))
        }
      />
      <QueueView key={list.loads} initialId={list.openId} />
    </>
  )
}

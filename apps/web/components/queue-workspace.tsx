"use client"

import { QueueView } from "@/components/queue-view"

/** The waiting list. A request typed in the chat opens it again, at what it proposed. */
export function QueueWorkspace({ initialId }: { initialId?: string }) {
  return <QueueView initialId={initialId} />
}

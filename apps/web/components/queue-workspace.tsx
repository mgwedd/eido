import { QueueView } from "@/components/queue-view"

/** The waiting list on its old address, full size. */
export function QueueWorkspace({ initialId }: { initialId?: string }) {
  return <QueueView initialId={initialId} size="full" />
}

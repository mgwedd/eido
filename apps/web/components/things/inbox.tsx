"use client"

import { InboxView } from "@/components/inbox/inbox-view"
import { useInbox } from "@/components/inbox/use-inbox"
import type { ThingProps } from "@/components/things/context"

/**
 * Clears an inbox in one approval: the groups it was sorted into, what happens to each, one
 * passkey, then the progress and the Undo.
 */
export default function InboxCard({ size }: ThingProps) {
  return <InboxView inbox={useInbox()} full={size === "full"} />
}

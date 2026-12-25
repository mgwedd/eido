"use client"

import { QueueView } from "@/components/queue-view"
import type { ThingProps } from "@/components/things/context"

export default function WaitingCard({ params, size }: ThingProps) {
  const intent = params["intent"]
  // Another proposal named while the card is up opens as if the card were new.
  return <QueueView key={intent ?? ""} initialId={intent} size={size} />
}

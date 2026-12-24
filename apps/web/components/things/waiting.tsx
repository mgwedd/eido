"use client"

import { QueueWorkspace } from "@/components/queue-workspace"
import type { ThingProps } from "@/components/things/context"

export default function WaitingCard({ params }: ThingProps) {
  return <QueueWorkspace initialId={params["intent"]} />
}

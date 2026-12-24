"use client"

import { ActivityView } from "@/components/activity-view"
import type { ThingProps } from "@/components/things/context"

export default function DoneCard({ params }: ThingProps) {
  return <ActivityView intentId={params["intent"]} />
}
